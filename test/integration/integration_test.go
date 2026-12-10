package integration

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gruntwork-io/terratest/modules/git"
	"github.com/gruntwork-io/terratest/modules/random"
	"github.com/gruntwork-io/terratest/modules/terraform"
	util "github.com/rancher/terraform-provider-rancher2/test"
	"github.com/stretchr/testify/require"
)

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

	id := fmt.Sprintf("integration-%s", random.UniqueId())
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
		"RANCHER_API_URL":    apiUrl,
		"RANCHER_INSECURE":   "true",
	}

	tokenKey := os.Getenv("RANCHER_TOKEN_KEY")
	if tokenKey != "" {
		envVars["RANCHER_TOKEN_KEY"] = tokenKey
	}
	bootstrapPassword := os.Getenv("RANCHER_BOOTSTRAP_PASSWORD")
	if bootstrapPassword != "" {
		envVars["RANCHER_BOOTSTRAP_PASSWORD"] = bootstrapPassword
	} else if tokenKey == "" {
		envVars["RANCHER_BOOTSTRAP_PASSWORD"] = "admin"
	}

	terraformOptions := terraform.WithDefaultRetryableErrors(t, &terraform.Options{
		TerraformDir: testDir,
		EnvVars:      envVars,
		NoColor:      true,
	})

	defer terraform.Destroy(t, terraformOptions)

	terraform.InitAndApply(t, terraformOptions)
}
