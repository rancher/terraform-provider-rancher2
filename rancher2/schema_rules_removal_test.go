package rancher2

import (
	"testing"

	"github.com/hashicorp/terraform-plugin-sdk/helper/schema"
	"github.com/hashicorp/terraform-plugin-sdk/terraform"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// Removing every `rules` block from the configuration must plan a change that
// clears the rules. When `rules` was Optional+Computed the SDK kept the rules
// from state, planned no diff, and any later update sent the old rules back.
func TestRulesRemovalPlansChange(t *testing.T) {
	cases := map[string]*schema.Resource{
		"rancher2_global_role":   resourceRancher2GlobalRole(),
		"rancher2_role_template": resourceRancher2RoleTemplate(),
	}

	for name, res := range cases {
		t.Run(name, func(t *testing.T) {
			state := &terraform.InstanceState{
				ID: "test",
				Attributes: map[string]string{
					"id":                   "test",
					"name":                 "example",
					"rules.#":              "1",
					"rules.0.api_groups.#": "1",
					"rules.0.api_groups.0": "management.cattle.io",
					"rules.0.resources.#":  "1",
					"rules.0.resources.0":  "clusters",
					"rules.0.verbs.#":      "3",
					"rules.0.verbs.0":      "get",
					"rules.0.verbs.1":      "list",
					"rules.0.verbs.2":      "watch",
				},
			}
			config := terraform.NewResourceConfigRaw(map[string]any{
				"name": "example",
			})

			diff, err := res.Diff(state, config, nil)
			require.NoError(t, err)
			require.NotNil(t, diff, "removing all rules blocks must produce a diff")

			change, ok := diff.Attributes["rules.#"]
			require.True(t, ok, "diff must include rules.#, got %v", diff.Attributes)
			assert.Equal(t, "1", change.Old)
			assert.Equal(t, "0", change.New)
		})
	}
}
