# Deploying the seismographs

One small droplet (1 vCPU / 1 GB is plenty — three calm poll loops, no paid RPC).

1. `doctl compute droplet create seismograph --region sfo3 --size s-1vcpu-1gb --image ubuntu-24-04-x64 --ssh-keys <key-id> --user-data-file deploy/cloud-init.yml --wait`
2. `scp .env root@<ip>:/opt/backdraft/.env` (Telegram token/chat, fee tiers, anything non-default)
3. `ssh root@<ip> 'cd /opt/backdraft && docker compose up -d'`
4. Watchtower keeps it on `ghcr.io/cdrn/backdraft:latest`; push to master = deploy. It cleans up replaced images. Roll back using the commit tag `ghcr.io/cdrn/backdraft:<sha>`. Changes to Compose itself require syncing `docker-compose.yml` and running `docker compose up -d` on the host.

Both services rotate logs at three 10 MB files apiece. Monitor free space on the volume's filesystem, not just database file sizes: SQLite reuses free pages internally, and WAL files and image updates need additional space. Delta and Funding raw history is not automatically expired.

Dashboards are bound to 127.0.0.1 on the box. Tunnel: `ssh -L 4750:localhost:4750 -L 4751:localhost:4751 root@<ip>` then open http://localhost:4750 for Spread or http://localhost:4751 for Cycle.

Data lives in the `seismograph-data` Docker volume (`/app/data/{delta,funding,spread,cycle}.db`). Back it up before destroying the droplet. Cycle retains summaries and signals, not every raw quote.
