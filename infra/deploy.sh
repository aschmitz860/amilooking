#!/bin/bash
# Ships the current code to the amilooking server: bundles it to S3, wakes the instance if needed,
# and rebuilds the container there. Run after `terraform apply`.
set -euo pipefail
cd "$(dirname "$0")"
BUCKET=$(terraform output -raw bucket)
INSTANCE=$(terraform output -raw instance_id)
REGION=$(terraform output -raw region)
URL=$(terraform output -raw url)

mkdir -p .build
echo "Bundling…"
(cd .. && git ls-files -co --exclude-standard | grep -v '^infra/' | tar -czf infra/.build/app.tgz -T -)
aws s3 cp --region "$REGION" .build/app.tgz "s3://$BUCKET/deploy/app.tgz"

state=$(aws ec2 describe-instances --region "$REGION" --instance-ids "$INSTANCE" --query 'Reservations[0].Instances[0].State.Name' --output text)
if [ "$state" = "stopping" ]; then aws ec2 wait instance-stopped --region "$REGION" --instance-ids "$INSTANCE"; state=stopped; fi
if [ "$state" = "stopped" ]; then
  echo "Starting the server…"
  aws ec2 start-instances --region "$REGION" --instance-ids "$INSTANCE" >/dev/null
fi
aws ec2 wait instance-running --region "$REGION" --instance-ids "$INSTANCE"

echo "Waiting for the server to register with Systems Manager…"
for _ in $(seq 60); do
  ping=$(aws ssm describe-instance-information --region "$REGION" --filters "Key=InstanceIds,Values=$INSTANCE" \
    --query 'InstanceInformationList[0].PingStatus' --output text 2>/dev/null || true)
  [ "$ping" = "Online" ] && break
  sleep 10
done

echo "Waiting for first-boot setup…"
for _ in $(seq 60); do
  cid=$(aws ssm send-command --region "$REGION" --instance-ids "$INSTANCE" --document-name AWS-RunShellScript \
    --parameters 'commands=["test -x /opt/amilooking/update.sh"]' --query Command.CommandId --output text)
  sleep 5
  st=$(aws ssm get-command-invocation --region "$REGION" --command-id "$cid" --instance-id "$INSTANCE" --query Status --output text 2>/dev/null || true)
  [ "$st" = "Success" ] && break
  sleep 10
done

echo "Building and restarting on the server (first time takes ~10 minutes)…"
cid=$(aws ssm send-command --region "$REGION" --instance-ids "$INSTANCE" --document-name AWS-RunShellScript \
  --timeout-seconds 3600 --parameters 'commands=["/opt/amilooking/update.sh 2>&1 | tail -40"],executionTimeout=["3600"]' \
  --query Command.CommandId --output text)
while true; do
  st=$(aws ssm get-command-invocation --region "$REGION" --command-id "$cid" --instance-id "$INSTANCE" --query Status --output text 2>/dev/null || echo Pending)
  case "$st" in Success|Failed|Cancelled|TimedOut) break;; esac
  sleep 15
done
aws ssm get-command-invocation --region "$REGION" --command-id "$cid" --instance-id "$INSTANCE" \
  --query '[StandardOutputContent,StandardErrorContent]' --output text | tail -40
echo "Deploy: $st"
echo "amilooking: $URL"
[ "$st" = "Success" ]
