# Deploying the seismographs

One small droplet (1 vCPU / 1 GB is plenty — three calm poll loops, no paid RPC).

1. `doctl compute droplet create seismograph --region sfo3 --size s-1vcpu-1gb --image ubuntu-24-04-x64 --ssh-keys <key-id> --user-data-file deploy/cloud-init.yml --wait`
2. `scp .env root@<ip>:/opt/backdraft/.env` (Telegram token/chat, fee tiers, anything non-default)
3. `ssh root@<ip> 'cd /opt/backdraft && docker compose up -d'`
4. Watchtower keeps it on `ghcr.io/cdrn/backdraft:latest`; push to master = deploy. It cleans up replaced images. Roll back using the commit tag `ghcr.io/cdrn/backdraft:<sha>`. Changes to Compose itself require syncing `docker-compose.yml` and running `docker compose up -d` on the host.

Both services rotate logs at three 10 MB files apiece. Spread keeps five days of raw data; Delta and Funding keep 30. Expiration runs in batches at whole-hour boundaries. Hourly summaries, opportunity records, events and paper trades do not expire. Back up the volume before upgrading: old raw rows cannot be reconstructed from summaries.

With `TG_BOT_TOKEN` and `TG_CHAT_ID` configured, Backdraft sends Telegram warnings at 85% and 90% disk use. At 95% it pauses collection and pruning on that filesystem; the dashboards remain available. Free space until usage is below 90% to resume automatically. Monitor the actual volume: SQLite reuses pages internally, and WAL files and image updates need additional space. To shrink the files, stop the writers, checkpoint WAL, back up the databases, and use `VACUUM INTO` on a filesystem with space for the new copy. Verify integrity and retained history before replacing any database. Never delete a live WAL.

Dashboards are bound to 127.0.0.1 on the box. Tunnel: `ssh -L 4750:localhost:4750 -L 4751:localhost:4751 root@<ip>` then open http://localhost:4750 for Spread or http://localhost:4751 for Cycle.

Data lives in the `seismograph-data` Docker volume (`/app/data/{delta,funding,spread,cycle}.db`). Back it up before destroying the droplet. Cycle retains summaries and signals, not every raw quote.
