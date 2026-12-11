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

resource "rancher2_machine_config_v2" "foo_harvester_v2" {
  generate_name = "foo-harvester-v2"

  harvester_config {
    vm_namespace = "default"

    cpu_count               = "2"
    cpu_pinning             = "true"
    isolate_emulator_thread = "true"

    memory_size = "4"

    disk_info = <<EOF
    {
        "disks": [{
            "imageName": "harvester-public/image-57hzg",
            "size": 40,
            "bootOrder": 1
        }]
    }
    EOF

    network_info = <<EOF
    {
        "interfaces": [{
            "networkName": "harvester-public/vlan1"
        }]
    }
    EOF

    ssh_user = "ubuntu"

    user_data = <<EOF
    package_update: true
    packages:
      - qemu-guest-agent
      - iptables
    runcmd:
      - - systemctl
        - enable
        - '--now'
        - qemu-guest-agent.service
    EOF
  }
}
