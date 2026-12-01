#!/bin/bash
# First boot of the amilooking GPU server. Installs the container service, the updater, and the idle stop.
set -euxo pipefail
mkdir -p /data /opt/amilooking

# The container brings its own CUDA runtime; the host only needs the driver. The AMI ships several full
# toolkits (~10 GB each), so keep just the default one to leave the disk for footage.
keep=$(readlink -f /usr/local/cuda || true)
for d in /usr/local/cuda-*; do [ "$d" = "$keep" ] || rm -rf "$d"; done

cat > /opt/amilooking/build.sh <<'EOF'
#!/bin/bash
# Builds the container from the bundle infra/deploy.sh uploaded.
set -euo pipefail
cd /opt/amilooking
aws s3 cp --region ${region} s3://${bucket}/deploy/app.tgz app.tgz
rm -rf src && mkdir src && tar -xzf app.tgz -C src
docker build -t amilooking src
EOF

cat > /opt/amilooking/update.sh <<'EOF'
#!/bin/bash
set -euo pipefail
/opt/amilooking/build.sh
systemctl restart amilooking
docker image prune -f
docker builder prune -f --keep-storage 6GB
EOF

cat > /opt/amilooking/idle.sh <<'EOF'
#!/bin/bash
# Stops the instance (shutdown = stop) when nobody has used the app for a while and nothing is processing,
# or after the hard cap. If the app never comes up, stops after 45 minutes rather than running up a bill.
up=$(awk '{print int($1)}' /proc/uptime)
if [ "$up" -gt $((${max_hours} * 3600)) ]; then logger "amilooking: max uptime reached"; shutdown -h now; exit; fi
h=$(curl -sf -m 5 http://127.0.0.1/healthz) || { [ "$up" -gt 2700 ] && { logger "amilooking: app not answering"; shutdown -h now; }; exit 0; }
read idle busy < <(echo "$h" | python3 -c 'import sys,json; d=json.load(sys.stdin); print(int(d["idle_s"]), int(d["busy"]))')
if [ "$busy" -eq 0 ] && [ "$idle" -gt $((${idle_minutes} * 60)) ] && [ "$up" -gt 900 ]; then
  logger "amilooking: idle $idle s, stopping"; shutdown -h now
fi
EOF
chmod +x /opt/amilooking/*.sh

cat > /etc/systemd/system/amilooking.service <<'EOF'
[Unit]
Description=amilooking
After=docker.service network-online.target
Requires=docker.service

[Service]
TimeoutStartSec=1800
ExecStartPre=-/usr/bin/docker rm -f amilooking
ExecStartPre=/bin/bash -c 'docker image inspect amilooking >/dev/null 2>&1 || /opt/amilooking/build.sh'
ExecStart=/usr/bin/docker run --rm --name amilooking --gpus all -p 80:8777 -v /data:/data \
  -e AWS_REGION=${region} -e AWS_DEFAULT_REGION=${region} -e AMILOOKING_SSM_PREFIX=${ssm_prefix} \
  -e AMILOOKING_MEDIA_WORKERS=2 amilooking
ExecStop=/usr/bin/docker stop -t 20 amilooking
Restart=always
RestartSec=30

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/amilooking-idle.service <<'EOF'
[Unit]
Description=amilooking idle stop
[Service]
Type=oneshot
ExecStart=/opt/amilooking/idle.sh
EOF

cat > /etc/systemd/system/amilooking-idle.timer <<'EOF'
[Unit]
Description=amilooking idle check
[Timer]
OnBootSec=5min
OnUnitActiveSec=5min
[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable amilooking.service amilooking-idle.timer
systemctl start amilooking-idle.timer
systemctl start --no-block amilooking.service
