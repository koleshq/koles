# Koles on DigitalOcean

To run Koles on a Droplet use [`../cloud/`](../cloud/README.md). This folder builds the image for the DigitalOcean **Marketplace**, with
[Packer](https://www.packer.io): Docker, the pulled images, and `koles-setup`, which the owner of a Droplet runs once with a domain. A Marketplace
app cannot ask for the domain before the Droplet exists, so there is no Koles until then, and the login message says so.

Not built yet: the build needs an account and a paid Droplet. `packer validate` passes.

To publish: a vendor account, the snapshot of a build, a clean run of `img_check.sh` from
[digitalocean/marketplace-partners](https://github.com/digitalocean/marketplace-partners) on it, and the form of the Vendor Portal. The vendor gives support.
