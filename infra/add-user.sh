#!/bin/bash
# Invites teammates: ./add-user.sh alice@example.com bob@example.com
# Each gets an email with the link and a temporary password.
set -euo pipefail
cd "$(dirname "$0")"
POOL=$(terraform output -raw user_pool_id)
REGION=$(terraform output -raw region)
for email in "$@"; do
  aws cognito-idp admin-create-user --region "$REGION" --user-pool-id "$POOL" --username "$email" \
    --user-attributes Name=email,Value="$email" Name=email_verified,Value=true --desired-delivery-mediums EMAIL >/dev/null
  echo "Invited $email"
done
