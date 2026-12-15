package rancher2

import (
	"testing"

	"github.com/hashicorp/terraform-plugin-sdk/helper/schema"
	"github.com/stretchr/testify/assert"
)

func TestClusterV2RKEConfigUpgradeStrategyDrainOptionsFields(t *testing.T) {
	fields := clusterV2RKEConfigUpgradeStrategyDrainOptionsFields()

	assert.Contains(t, fields, "grace_period")
	assert.Equal(t, -1, fields["grace_period"].Default)
	assert.True(t, fields["grace_period"].Optional)
	assert.False(t, fields["grace_period"].Computed)

	resource := &schema.Resource{
		Schema: fields,
	}
	d := schema.TestResourceDataRaw(t, resource.Schema, map[string]interface{}{})
	assert.Equal(t, -1, d.Get("grace_period"))
}
