package integration

import (
	"bytes"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gruntwork-io/terratest/modules/git"
	"github.com/gruntwork-io/terratest/modules/random"
	"github.com/gruntwork-io/terratest/modules/terraform"
	util "github.com/rancher/terraform-provider-rancher2/test"
	"github.com/stretchr/testify/require"
)

// loginRancher logs into Rancher with local provider credentials and retrieves a token with retries.
func loginRancher(apiUrl, username, password string) (string, error) {
	client := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
		},
		Timeout: 30 * time.Second,
	}
	body, err := json.Marshal(map[string]string{
		"username": username,
		"password": password,
	})
	if err != nil {
		return "", err
	}

	var lastErr error
	for attempt := 1; attempt <= 12; attempt++ {
		resp, err := client.Post(apiUrl+"/v3-public/localProviders/local?action=login", "application/json", bytes.NewReader(body))
		if err != nil {
			lastErr = err
			time.Sleep(5 * time.Second)
			continue
		}

		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			resp.Body.Close()
			lastErr = fmt.Errorf("login failed with status: %s", resp.Status)
			time.Sleep(5 * time.Second)
			continue
		}

		var res struct {
			Token string `json:"token"`
		}
		decodeErr := json.NewDecoder(resp.Body).Decode(&res)
		resp.Body.Close()
		if decodeErr != nil {
			lastErr = decodeErr
			time.Sleep(5 * time.Second)
			continue
		}
		return res.Token, nil
	}
	return "", fmt.Errorf("failed to login after 12 attempts: %w", lastErr)
}

// copyDirectory copies all files from src to dst.
func copyDirectory(src, dst string) error {
	entries, err := os.ReadDir(src)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dst, 0755); err != nil {
		return err
	}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		srcFile := filepath.Join(src, entry.Name())
		dstFile := filepath.Join(dst, entry.Name())
		if err := copyFile(srcFile, dstFile); err != nil {
			return err
		}
	}
	return nil
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	defer out.Close()

	_, err = io.Copy(out, in)
	return err
}

func TestLocalRancherIntegration(t *testing.T) {
	target := os.Getenv("TEST_TARGET")
	if target == "" {
		t.Skip("TEST_TARGET not set; skipping integration test")
	}

	repoRoot, err := filepath.Abs(git.GetRepoRootContext(t, t.Context(), ""))
	require.NoError(t, err, "Failed to get repository root")

	// Resolve example directory path
	var exampleDir string
	if filepath.IsAbs(target) {
		exampleDir = target
	} else if strings.HasPrefix(target, "examples/") {
		exampleDir = filepath.Join(repoRoot, target)
	} else {
		// Attempt finding under examples/resources or examples/data-sources
		resDir := filepath.Join(repoRoot, "examples", "resources", target)
		dsDir := filepath.Join(repoRoot, "examples", "data-sources", target)
		if info, err := os.Stat(resDir); err == nil && info.IsDir() {
			exampleDir = resDir
		} else if info, err := os.Stat(dsDir); err == nil && info.IsDir() {
			exampleDir = dsDir
		} else {
			exampleDir = filepath.Join(repoRoot, target)
		}
	}

	info, err := os.Stat(exampleDir)
	require.NoError(t, err, "Target directory does not exist: %s", exampleDir)
	require.True(t, info.IsDir(), "Target path is not a directory: %s", exampleDir)

	id := fmt.Sprintf("integration-%s", random.UniqueID())
	testDir := filepath.Join(repoRoot, "test", "data", id)
	defer os.RemoveAll(testDir)

	err = copyDirectory(exampleDir, testDir)
	require.NoError(t, err, "Failed to copy example files to test directory")

	terraformRcPath := filepath.Join(testDir, ".terraformrc")
	err = util.WriteTerraformRc(t, terraformRcPath)
	require.NoError(t, err, "Failed to write .terraformrc")

	apiUrl := os.Getenv("RANCHER_API_URL")
	if apiUrl == "" {
		httpsPort := os.Getenv("HTTPS_PORT")
		if httpsPort == "" || httpsPort == "443" {
			apiUrl = "https://127.0.0.1.nip.io"
		} else {
			apiUrl = fmt.Sprintf("https://127.0.0.1.nip.io:%s", httpsPort)
		}
	}

	envVars := map[string]string{
		"TF_CLI_CONFIG_FILE": terraformRcPath,
		"RANCHER_URL":        apiUrl,
		"RANCHER_API_URL":    apiUrl,
		"RANCHER_INSECURE":   "true",
	}

	tokenKey := os.Getenv("RANCHER_TOKEN_KEY")
	if tokenKey == "" {
		bootstrapPassword := os.Getenv("RANCHER_BOOTSTRAP_PASSWORD")
		if bootstrapPassword == "" {
			bootstrapPassword = "admin"
		}
		token, err := loginRancher(apiUrl, "admin", bootstrapPassword)
		require.NoError(t, err, "Failed to authenticate with Rancher API at %s", apiUrl)
		require.NotEmpty(t, token, "Rancher login returned an empty token")
		tokenKey = token
	}
	envVars["RANCHER_TOKEN_KEY"] = tokenKey

	terraformOptions := terraform.WithDefaultRetryableErrors(t, &terraform.Options{
		TerraformDir: testDir,
		EnvVars:      envVars,
		NoColor:      true,
	})

	defer terraform.DestroyContext(t, t.Context(), terraformOptions)

	terraform.InitAndApplyContext(t, t.Context(), terraformOptions)

	// Validate expected outputs if present
	if strings.Contains(exampleDir, "rancher2_cluster_v2") {
		cpGracePeriod := terraform.OutputContext(t, t.Context(), terraformOptions, "control_plane_drain_grace_period")
		workerGracePeriod := terraform.OutputContext(t, t.Context(), terraformOptions, "worker_drain_grace_period")
		require.Equal(t, "-1", cpGracePeriod, "Expected control_plane_drain_grace_period to default to -1")
		require.Equal(t, "-1", workerGracePeriod, "Expected worker_drain_grace_period to default to -1")
	}
}
