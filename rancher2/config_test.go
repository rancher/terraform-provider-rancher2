package rancher2

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/rancher/norman/clientbase"
	"github.com/rancher/norman/types"
	managementClient "github.com/rancher/rancher/pkg/client/generated/management/v3"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestFindUserByPrincipalID(t *testing.T) {
	users := []managementClient.User{
		{
			Resource:     types.Resource{ID: "user-local"},
			PrincipalIDs: []string{"local://local:user-local"},
		},
		{
			Resource:     types.Resource{ID: "user-remote"},
			PrincipalIDs: []string{"saml://remote-user", "local://user-remote"},
		},
	}

	tests := []struct {
		name        string
		principalID string
		expected    *managementClient.User
	}{
		{
			name:        "local user principal",
			principalID: "local://local:user-local",
			expected:    &users[0],
		},
		{
			name:        "external user principal",
			principalID: "saml://remote-user",
			expected:    &users[1],
		},
		{
			name:        "secondary local principal",
			principalID: "local://user-remote",
			expected:    &users[1],
		},
		{
			name:        "not found",
			principalID: "unknown://nobody",
			expected:    nil,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := findUserByPrincipalID(users, tt.principalID)
			assert.Equal(t, tt.expected, got)
		})
	}
}

func TestAuthConfigUpdateBody(t *testing.T) {
	t.Run("without keepEmpty returns the object unchanged", func(t *testing.T) {
		obj := &managementClient.GithubConfig{Name: "github"}

		body, err := authConfigUpdateBody(obj)

		assert.NoError(t, err)
		assert.Same(t, obj, body)
	})

	t.Run("sends empty keepEmpty fields", func(t *testing.T) {
		obj := &managementClient.GithubConfig{Name: "github", ClientID: "client-id"}

		body, err := authConfigUpdateBody(obj, managementClient.AuthConfigFieldDisplayName)

		assert.NoError(t, err)
		assert.Equal(t, map[string]interface{}{
			"name":        "github",
			"clientId":    "client-id",
			"displayName": "",
		}, body)
	})

	t.Run("keeps set keepEmpty fields", func(t *testing.T) {
		obj := &managementClient.GithubConfig{Name: "github", DisplayName: "Login via GitHub"}

		body, err := authConfigUpdateBody(obj, managementClient.AuthConfigFieldDisplayName)

		assert.NoError(t, err)
		assert.Equal(t, "Login via GitHub", body.(map[string]interface{})["displayName"])
	})
}

func TestCheckAuthConfigType(t *testing.T) {
	existing := &managementClient.AuthConfig{Name: "github", Type: managementClient.GithubConfigType}

	t.Run("same type", func(t *testing.T) {
		obj := &managementClient.GithubConfig{Name: "github", Type: managementClient.GithubConfigType}

		assert.NoError(t, checkAuthConfigType("github", existing, obj))
	})

	t.Run("different type", func(t *testing.T) {
		obj := &managementClient.GithubAppConfig{Name: "github", Type: managementClient.GithubAppConfigType}

		err := checkAuthConfigType("github", existing, obj)

		assert.EqualError(t, err, "Auth Config github already exists with type githubConfig, not githubAppConfig")
	})

	t.Run("missing type", func(t *testing.T) {
		obj := &managementClient.GithubConfig{Name: "github"}

		err := checkAuthConfigType("github", existing, obj)

		assert.EqualError(t, err, "Auth Config github has no type")
	})
}

func TestCheckAuthConfigCanBeEnabledSkipsDisabled(t *testing.T) {
	// A disabled AuthConfig never needs the management client.
	obj := &managementClient.OKTAConfig{Name: "okta", Type: managementClient.OKTAConfigType}

	assert.NoError(t, (&Config{}).CheckAuthConfigCanBeEnabled("okta", obj))
}

func TestAuthConfigCreateBody(t *testing.T) {
	t.Run("adds the cleanup annotation", func(t *testing.T) {
		obj := &managementClient.OKTAConfig{Name: "okta", Type: managementClient.OKTAConfigType}

		body, err := authConfigCreateBody(obj)

		assert.NoError(t, err)
		assert.Equal(t, map[string]interface{}{
			"name":    "okta",
			"type":    managementClient.OKTAConfigType,
			"enabled": false,
			"annotations": map[string]interface{}{
				"management.cattle.io/auth-provider-cleanup": "rancher-locked",
			},
		}, body)
	})

	t.Run("creates the AuthConfig disabled even if obj is enabled", func(t *testing.T) {
		obj := &managementClient.OKTAConfig{Name: "okta", Type: managementClient.OKTAConfigType, Enabled: true}

		body, err := authConfigCreateBody(obj)

		assert.NoError(t, err)
		assert.Equal(t, false, body["enabled"])
	})

	t.Run("keeps existing annotations", func(t *testing.T) {
		obj := &managementClient.OKTAConfig{
			Name:        "okta",
			Type:        managementClient.OKTAConfigType,
			Annotations: map[string]string{"example.com/owner": "team-a"},
		}

		body, err := authConfigCreateBody(obj)

		assert.NoError(t, err)
		assert.Equal(t, map[string]interface{}{
			"example.com/owner":                          "team-a",
			"management.cattle.io/auth-provider-cleanup": "rancher-locked",
		}, body["annotations"])
	})
}

func TestCreateOrUpdateAuthConfigCreatingAMissingAuthConfig(t *testing.T) {
	t.Run("stores provider fields with an update after the create", func(t *testing.T) {
		rancher := newFakeRancher(t)
		config := rancher.config(t)
		obj := &managementClient.KeyCloakOIDCConfig{
			Name:    "keycloakoidc",
			Type:    managementClient.KeyCloakOIDCConfigType,
			Enabled: true,
			Issuer:  "https://keycloak.example.com/realms/test",
		}

		err := config.CreateOrUpdateAuthConfig("keycloakoidc", obj, &managementClient.KeyCloakOIDCConfig{}, managementClient.AuthConfigFieldDisplayName)

		require.NoError(t, err)
		assert.Equal(t, []string{
			"GET /v3/authconfigs/keycloakoidc",
			"POST /v3/authconfigs",
			"GET /v3/authconfigs/keycloakoidc",
			"PUT /v3/authconfigs/keycloakoidc",
		}, rancher.requestLines())

		stored := rancher.stored("keycloakoidc")
		assert.Equal(t, "https://keycloak.example.com/realms/test", stored["issuer"])
		assert.Equal(t, true, stored["enabled"])
		assert.Equal(t, "", stored["displayName"])
	})

	t.Run("leaves the AuthConfig disabled when the update fails", func(t *testing.T) {
		rancher := newFakeRancher(t)
		rancher.failUpdates = true
		config := rancher.config(t)
		obj := &managementClient.KeyCloakOIDCConfig{
			Name:    "keycloakoidc",
			Type:    managementClient.KeyCloakOIDCConfigType,
			Enabled: true,
			Issuer:  "https://keycloak.example.com/realms/test",
		}

		err := config.CreateOrUpdateAuthConfig("keycloakoidc", obj, &managementClient.KeyCloakOIDCConfig{}, managementClient.AuthConfigFieldDisplayName)

		require.Error(t, err)
		assert.Equal(t, false, rancher.stored("keycloakoidc")["enabled"])
	})
}

// fakeRancher is a Rancher API that, like Rancher, only stores the common
// AuthConfig fields when an AuthConfig is created through the generic
// authConfig type, and stores the rest when it is updated through its self link.
type fakeRancher struct {
	server *httptest.Server

	failUpdates bool

	mu       sync.Mutex
	requests []fakeRequest
	configs  map[string]map[string]interface{}
}

type fakeRequest struct {
	Method string
	Path   string
	Body   map[string]interface{}
}

func newFakeRancher(t *testing.T) *fakeRancher {
	t.Helper()

	f := &fakeRancher{configs: map[string]map[string]interface{}{}}
	f.server = httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(f.server.Close)

	return f
}

func (f *fakeRancher) config(t *testing.T) *Config {
	t.Helper()

	client, err := managementClient.NewClient(&clientbase.ClientOpts{
		URL:      f.server.URL + "/v3",
		TokenKey: "token",
	})
	require.NoError(t, err)

	return &Config{Client: Client{Management: client}}
}

func (f *fakeRancher) requestLines() []string {
	f.mu.Lock()
	defer f.mu.Unlock()

	lines := make([]string, 0, len(f.requests))
	for _, r := range f.requests {
		lines = append(lines, r.Method+" "+r.Path)
	}

	return lines
}

func (f *fakeRancher) stored(name string) map[string]interface{} {
	f.mu.Lock()
	defer f.mu.Unlock()

	return f.configs[name]
}

func (f *fakeRancher) serve(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()

	var body map[string]interface{}
	if r.Body != nil {
		_ = json.NewDecoder(r.Body).Decode(&body)
	}

	base := f.server.URL + "/v3"
	w.Header().Set("Content-Type", "application/json")

	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/v3":
		w.Header().Set("X-API-Schemas", base)
		f.write(w, http.StatusOK, f.schemas(base))
		return
	case r.Method == http.MethodGet && r.URL.Path == "/v3/features/multiple-auth-providers":
		f.write(w, http.StatusOK, map[string]interface{}{"id": "multiple-auth-providers", "value": true})
		return
	}

	f.requests = append(f.requests, fakeRequest{r.Method, r.URL.Path, body})

	name := strings.TrimPrefix(r.URL.Path, "/v3/authconfigs/")
	switch {
	case r.Method == http.MethodPost && r.URL.Path == "/v3/authconfigs":
		name = body["name"].(string)
		f.configs[name] = map[string]interface{}{
			"id":          name,
			"name":        name,
			"type":        body["type"],
			"enabled":     body["enabled"],
			"annotations": body["annotations"],
		}
		f.write(w, http.StatusCreated, f.withLinks(f.configs[name], base))
	case r.Method == http.MethodGet && f.configs[name] != nil:
		f.write(w, http.StatusOK, f.withLinks(f.configs[name], base))
	case r.Method == http.MethodPut && f.failUpdates:
		f.write(w, http.StatusInternalServerError, map[string]interface{}{"type": "error", "code": "ServerError"})
	case r.Method == http.MethodPut && f.configs[name] != nil:
		for k, v := range body {
			f.configs[name][k] = v
		}
		f.write(w, http.StatusOK, f.withLinks(f.configs[name], base))
	default:
		f.write(w, http.StatusNotFound, map[string]interface{}{"type": "error", "code": "NotFound"})
	}
}

func (f *fakeRancher) write(w http.ResponseWriter, status int, v interface{}) {
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (f *fakeRancher) withLinks(config map[string]interface{}, base string) map[string]interface{} {
	out := map[string]interface{}{}
	for k, v := range config {
		out[k] = v
	}
	out["links"] = map[string]string{"self": base + "/authconfigs/" + config["name"].(string)}

	return out
}

func (f *fakeRancher) schemas(base string) types.SchemaCollection {
	schema := func(id, plural string, collection []string) types.Schema {
		return types.Schema{
			ID:                id,
			PluralName:        plural,
			CollectionMethods: collection,
			ResourceMethods:   []string{"GET", "PUT"},
			Links:             map[string]string{"collection": base + "/" + plural},
		}
	}

	return types.SchemaCollection{Data: []types.Schema{
		schema(managementClient.AuthConfigType, "authconfigs", []string{"GET", "POST"}),
		schema(managementClient.FeatureType, "features", []string{"GET"}),
	}}
}
