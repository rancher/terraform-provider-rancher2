terraform {
  required_version = ">= 1.5.0"

  required_providers {
    rancher2 = {
      source  = "rancher/rancher2"
      version = ">= 0.0.0"
    }
  }
}

provider "rancher2" {
  insecure = true
}

resource "rancher2_cluster_v2" "test_grace_period" {
  name               = "test-grace-period"
  kubernetes_version = "v1.30.1+k3s1"

  rke_config {
    upgrade_strategy {
      control_plane_concurrency = "1"
      control_plane_drain_options {
        enabled = true
      }
      worker_concurrency = "1"
      worker_drain_options {
        enabled = true
      }
    }
  }
}

output "cluster_name" {
  value       = rancher2_cluster_v2.test_grace_period.name
  description = "The name of the cluster"
}

output "control_plane_drain_grace_period" {
  value       = rancher2_cluster_v2.test_grace_period.rke_config[0].upgrade_strategy[0].control_plane_drain_options[0].grace_period
  description = "Default grace period for control plane drain options"
}

output "worker_drain_grace_period" {
  value       = rancher2_cluster_v2.test_grace_period.rke_config[0].upgrade_strategy[0].worker_drain_options[0].grace_period
  description = "Default grace period for worker drain options"
}
