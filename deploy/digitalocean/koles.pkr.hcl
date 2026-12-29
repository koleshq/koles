# The image of a DigitalOcean Marketplace app: Ubuntu 24.04 with Docker and the pulled images, and no secret in it.
# koles-setup makes the secrets on each Droplet. The build starts a paid Droplet and leaves a paid snapshot.
#   packer init . && DIGITALOCEAN_TOKEN=… packer build .
packer {
  required_plugins {
    digitalocean = {
      source  = "github.com/digitalocean/digitalocean"
      version = "~> 1.4"
    }
  }
}

variable "region" {
  type    = string
  default = "fra1"
}

# reads DIGITALOCEAN_TOKEN
source "digitalocean" "koles" {
  image         = "ubuntu-24-04-x64"
  region        = var.region
  size          = "s-1vcpu-2gb"
  ssh_username  = "root"
  snapshot_name = "koles-v0.5.0-{{timestamp}}"
}

build {
  sources = ["source.digitalocean.koles"]

  provisioner "shell" {
    inline = [
      "cloud-init status --wait",
      "apt-get -qq update && DEBIAN_FRONTEND=noninteractive apt-get -qqy -o Dpkg::Options::=--force-confold dist-upgrade",
      "DEBIAN_FRONTEND=noninteractive apt-get -qqy install docker.io docker-compose-v2 openssl ufw",
      "mkdir -p /opt/koles",
    ]
  }
  provisioner "file" {
    source      = "${path.root}/../cloud/docker-compose.yml"
    destination = "/opt/koles/docker-compose.yml"
  }
  provisioner "file" {
    source      = "${path.root}/../cloud/koles-setup"
    destination = "/usr/local/sbin/koles-setup"
  }
  provisioner "file" {
    source      = "${path.root}/motd"
    destination = "/etc/update-motd.d/99-koles"
  }
  provisioner "shell" {
    inline = [
      "chmod 755 /usr/local/sbin/koles-setup /etc/update-motd.d/99-koles",
      "for image in $(sed -n 's/^ *image: //p' /opt/koles/docker-compose.yml); do docker pull -q $image; done",
      "ufw limit ssh && ufw allow http && ufw allow https && ufw --force enable",
      # what DigitalOcean's img_check.sh asks for: no keys, no logs, no history, cloud-init as new
      "apt-get -qqy autoremove && apt-get -qqy clean && rm -rf /tmp/* /var/tmp/* /var/lib/apt/lists/*",
      "rm -f /root/.ssh/authorized_keys /etc/ssh/ssh_host_* /root/.bash_history",
      "find /var/log -type f -exec truncate -s 0 {} +",
      "cloud-init clean --logs --seed",
    ]
  }
}
