#!/usr/bin/env bash
# Creates the RSA keys this server proves itself to JLR with, in Key Vault, and prints the public
# certificate to paste into the Data Hub portal. infra/setup.sh runs it; run it yourself to see
# the certificate again:
#
#   ./infra/jlr-keys.sh
#
# Secrets it writes when they're missing:
#   jlr-client-key    signs the client assertion at sign-in. RSA 2048, PKCS#8 DER, base64
#   jlr-client-cert   its self-signed public certificate (PEM), valid for a year. Not secret
#   jlr-dpop-key      signs the DPoP proof on each API call. Same format as the client key
#
# ROTATE=1 replaces all three. JLR can't change the certificate on a credential, and allows one
# active credential per account, so rotating also means deleting the old credential in the portal
# and creating one with the new certificate and a new client id. Everyone has to sign in again.
#
# Only the certificate is printed. Private keys pass through a private temp directory that is
# deleted on exit.
set -euo pipefail

RESOURCE_GROUP="${RESOURCE_GROUP:-rg-incontrol-mcp}"
KEY_VAULT_NAME="${KEY_VAULT_NAME:-$(az keyvault list -g "$RESOURCE_GROUP" --query '[0].name' -o tsv)}"
[[ -n "$KEY_VAULT_NAME" ]] || { echo "no Key Vault in $RESOURCE_GROUP; run infra/setup.sh first" >&2; exit 1; }
CERT_DAYS=365
WARN_DAYS=30

TMP="$(umask 077 && mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

retry() { # retry a command while new role assignments propagate
  for i in $(seq 1 12); do
    if "$@" 2>/dev/null; then return 0; fi
    [[ $i -lt 12 ]] || { "$@"; return 1; }
    sleep 10
  done
}

new_key() { # <name>: writes $TMP/<name>.pem and the base64 DER form the server reads
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$TMP/$1.pem" 2>/dev/null
  openssl pkcs8 -topk8 -nocrypt -in "$TMP/$1.pem" -outform DER -out "$TMP/$1.der"
  openssl base64 -A -in "$TMP/$1.der" -out "$TMP/$1.b64"
}

put_secret() { # <secret name> <file> <content type>
  az keyvault secret set --vault-name "$KEY_VAULT_NAME" --name "$1" --file "$2" \
    --encoding utf-8 --content-type "$3" -o none
}

get_secret() { az keyvault secret show --vault-name "$KEY_VAULT_NAME" --name "$1" --query value -o tsv; }

# Look secrets up in the list, so a failed request stops the script instead of reading as "missing"
# and replacing a live key.
retry az keyvault secret list --vault-name "$KEY_VAULT_NAME" -o none
NAMES="$(az keyvault secret list --vault-name "$KEY_VAULT_NAME" --query '[].name' -o tsv)"
has() { grep -qx "$1" <<<"$NAMES"; }

CREATED=0
if [[ "${ROTATE:-}" == "1" ]] || ! has jlr-client-key; then
  echo "==> Writing a new jlr-client-key and jlr-client-cert"
  new_key client
  # A config of our own, because openssl's default one marks self-signed certificates as a CA.
  cat >"$TMP/cert.cnf" <<'EOT'
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = incontrol-mcp
[ext]
basicConstraints = critical,CA:FALSE
subjectKeyIdentifier = hash
EOT
  openssl req -new -x509 -sha256 -days "$CERT_DAYS" -config "$TMP/cert.cnf" \
    -key "$TMP/client.pem" -out "$TMP/new-cert.pem"
  put_secret jlr-client-cert "$TMP/new-cert.pem" "public certificate (PEM)"
  put_secret jlr-client-key "$TMP/client.b64" "RSA 2048 private key, PKCS8 DER, base64"
  CREATED=1
else
  echo "==> jlr-client-key already exists (ROTATE=1 to replace it)"
fi

if [[ "${ROTATE:-}" == "1" ]] || ! has jlr-dpop-key; then
  echo "==> Writing a new jlr-dpop-key"
  new_key dpop
  put_secret jlr-dpop-key "$TMP/dpop.b64" "RSA 2048 private key, PKCS8 DER, base64"
  CREATED=1
else
  echo "==> jlr-dpop-key already exists (ROTATE=1 to replace it)"
fi

# Print what's in the vault, after checking it belongs to the key there. A run that stopped
# between the two writes, or a hand-edited secret, would otherwise give JLR the wrong certificate.
get_secret jlr-client-cert >"$TMP/cert.pem"
get_secret jlr-client-key >"$TMP/live.b64"
openssl base64 -d -A -in "$TMP/live.b64" -out "$TMP/live.der"
KEY_PUBLIC="$(openssl pkey -inform DER -in "$TMP/live.der" -pubout)"
CERT_PUBLIC="$(openssl x509 -in "$TMP/cert.pem" -noout -pubkey)"
if [[ "$KEY_PUBLIC" != "$CERT_PUBLIC" ]]; then
  echo "jlr-client-cert doesn't match jlr-client-key. Run ROTATE=1 ./infra/jlr-keys.sh." >&2
  exit 1
fi

if ! openssl x509 -in "$TMP/cert.pem" -noout -checkend $((WARN_DAYS * 86400)) >/dev/null; then
  echo "WARNING: this certificate expires within $WARN_DAYS days (or already has). Run with ROTATE=1." >&2
fi

echo
echo "Public certificate for the JLR Data Hub portal ($(openssl x509 -in "$TMP/cert.pem" -noout -enddate | sed 's/notAfter=/expires /')):"
echo
openssl x509 -in "$TMP/cert.pem"

# setup.sh refreshes the app itself. On its own, this script has to say that it's needed.
if [[ "$CREATED" == "1" && "${FROM_SETUP:-}" != "1" ]]; then
  cat <<'EOT'

In the portal, replace the credential with a new one that uses this certificate. Then run
infra/setup.sh with REFRESH=1 and the new JLR_CLIENT_ID, so the app picks up both.
EOT
fi
if [[ -n "${CREATED_FILE:-}" ]]; then echo "$CREATED" >"$CREATED_FILE"; fi
