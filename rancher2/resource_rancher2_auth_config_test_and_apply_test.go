package rancher2

import (
	"testing"

	"github.com/google/go-cmp/cmp"
	managementClient "github.com/rancher/rancher/pkg/client/generated/management/v3"
)

func TestOpenLdapTestAndApplyInputSetsConfigName(t *testing.T) {
	cfg := &managementClient.LdapConfig{Enabled: true}

	got := newOpenLdapTestAndApplyInput("openldap-b", cfg, "user", "pass")

	want := &managementClient.OpenLdapTestAndApplyInput{
		ConfigName: "openldap-b",
		LdapConfig: cfg,
		Username:   "user",
		Password:   "pass",
	}
	if diff := cmp.Diff(want, got); diff != "" {
		t.Errorf("input mismatch (-want +got):\n%s", diff)
	}
}

func TestFreeIpaTestAndApplyInputSetsConfigName(t *testing.T) {
	cfg := &managementClient.LdapConfig{Enabled: true}

	got := newFreeIpaTestAndApplyInput("freeipa-b", cfg, "user", "pass")

	want := &managementClient.FreeIpaTestAndApplyInput{
		ConfigName: "freeipa-b",
		LdapConfig: cfg,
		Username:   "user",
		Password:   "pass",
	}
	if diff := cmp.Diff(want, got); diff != "" {
		t.Errorf("input mismatch (-want +got):\n%s", diff)
	}
}

func TestActiveDirectoryTestAndApplyInputSetsConfigName(t *testing.T) {
	cfg := &managementClient.ActiveDirectoryConfig{Enabled: true}

	got := newActiveDirectoryTestAndApplyInput("activedirectory-b", cfg, "user", "pass")

	want := &managementClient.ActiveDirectoryTestAndApplyInput{
		ConfigName:            "activedirectory-b",
		ActiveDirectoryConfig: cfg,
		Enabled:               true,
		Username:              "user",
		Password:              "pass",
	}
	if diff := cmp.Diff(want, got); diff != "" {
		t.Errorf("input mismatch (-want +got):\n%s", diff)
	}
}
