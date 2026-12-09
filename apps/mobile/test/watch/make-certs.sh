#!/bin/sh
# A throwaway certificate authority and a certificate for 127.0.0.1, so the stub gateway can serve
# HTTPS to simulators: the iPhone app only pairs with an https address, and the shipped app keeps
# that rule. Add the authority to each simulator with
#   xcrun simctl keychain <udid> add-root-cert <dir>/ca.pem
# Usage: make-certs.sh <dir>
set -eu
dir="$1"
mkdir -p "$dir"
cd "$dir"
openssl req -x509 -newkey rsa:2048 -nodes -keyout ca-key.pem -out ca.pem -days 30 \
  -subj "/CN=Hark stub test CA" \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -keyout key.pem -out cert.csr -subj "/CN=127.0.0.1" 2>/dev/null
printf "subjectAltName=IP:127.0.0.1,DNS:localhost\nextendedKeyUsage=serverAuth\nkeyUsage=critical,digitalSignature,keyEncipherment\nbasicConstraints=CA:FALSE\n" > cert.ext
openssl x509 -req -in cert.csr -CA ca.pem -CAkey ca-key.pem -CAcreateserial -out cert.pem -days 30 \
  -extfile cert.ext 2>/dev/null
rm -f cert.csr cert.ext ca.srl
echo "$dir/ca.pem"
