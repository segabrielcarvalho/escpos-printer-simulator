#!/usr/bin/env sh
# Discovery test: runs two virtual printers with their own IP and MAC on an
# isolated macvlan (or ipvlan) Docker network and proves, from another container
# on the same network, that
#   (a) a TCP scan of the subnet on port 9100 finds them,
#   (b) an mDNS / DNS-SD query for _pdl-datastream._tcp finds them,
#   (c) SNMP returns sysDescr, sysName, sysObjectID, hrDeviceDescr,
#       prtGeneralPrinterName, hrPrinterStatus and hrPrinterDetectedErrorState,
#       and the status objects follow the printer panel (paper out, cover open).
# Everything it creates is removed at the end.
#
#   sh scripts/lan-test/run.sh [macvlan|ipvlan]
set -eu
DRIVER="${1:-macvlan}"
IMAGE="${IMAGE:-escpos-printer-simulator:latest}"
NET="escpos-lan-test-$$"
SUBNET_PREFIX="10.77.$(( $$ % 200 + 20 ))"
HERE="$(cd "$(dirname "$0")" && pwd)"
TOOLS="escpos-lan-test-tools:local"

cleanup() {
  docker rm -f "$NET-receipt" "$NET-kitchen" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker build -q -t "$TOOLS" -f "$HERE/Dockerfile.tools" "$HERE" >/dev/null
# No parent interface: Docker uses a dummy link, so the network is isolated from your LAN.
if [ "$DRIVER" = ipvlan ]; then
  docker network create -d ipvlan -o ipvlan_mode=l2 --subnet "$SUBNET_PREFIX.0/24" "$NET" >/dev/null
else
  docker network create -d macvlan --subnet "$SUBNET_PREFIX.0/24" "$NET" >/dev/null
fi

start() { # name ip mac paper columns codepage
  mac_opt=""
  [ "$DRIVER" = macvlan ] && mac_opt="--mac-address $3"
  # shellcheck disable=SC2086
  docker run -d --name "$NET-$1" --hostname "$1-printer" --network "$NET" --ip "$2" $mac_opt \
    -e LAN_MODE=true -e HTTP_PORT=80 -e PRINTER_NAME="$1 printer" -e MDNS_HOSTNAME="$1-printer" \
    -e PAPER_WIDTH="$4" -e COLUMNS="$5" -e CODEPAGE="$6" "$IMAGE" >/dev/null
}
start receipt "$SUBNET_PREFIX.50" 02:50:52:4e:54:50 80 48 cp850
start kitchen "$SUBNET_PREFIX.51" 02:50:52:4e:54:51 58 32 cp860
sleep 3

docker run --rm --network "$NET" --ip "$SUBNET_PREFIX.10" -e P="$SUBNET_PREFIX" "$TOOLS" sh -euc '
fail() { echo "FAIL: $*"; exit 1; }
echo "== (a) nmap -p 9100 $P.0/24"
scan=$(nmap -n -Pn -p 9100 --open -T4 "$P.0/24" -oG - | grep "9100/open" || true)
echo "$scan"
[ "$(echo "$scan" | grep -c 9100/open)" = 2 ] || fail "expected 2 hosts with 9100 open"

echo; echo "== (b) mDNS query for _pdl-datastream._tcp.local"
out=$(python3 /usr/local/bin/mdns_query.py "$P.10")
echo "$out"
echo "$out" | grep -q "SRV receipt printer._pdl-datastream._tcp.local = receipt-printer.local:9100" || fail "receipt printer not announced"
echo "$out" | grep -q "A kitchen-printer.local = $P.51" || fail "kitchen printer address not announced"

echo; echo "== (c) SNMP v2c"
snmpget -v2c -c public -On "$P.50" 1.3.6.1.2.1.1.1.0 1.3.6.1.2.1.1.2.0 1.3.6.1.2.1.1.5.0 \
  1.3.6.1.2.1.25.3.2.1.3.1 1.3.6.1.2.1.43.5.1.1.16.1 1.3.6.1.2.1.25.3.5.1.1.1 1.3.6.1.2.1.25.3.5.1.2.1
curl -sf -o /dev/null -XPUT "http://$P.50/api/printers/receipt-printer/state" -d "{\"paperOut\":true,\"coverOpen\":true}"
echo "-- after paperOut + coverOpen:"
st=$(snmpget -v2c -c public -On "$P.50" 1.3.6.1.2.1.25.3.5.1.1.1 1.3.6.1.2.1.25.3.5.1.2.1 1.3.6.1.2.1.43.16.5.1.2.1.1)
echo "$st"
echo "$st" | grep -q "other(1)" || fail "hrPrinterStatus should be other(1)"
echo "$st" | grep -q "Hex-STRING: 4A 00" || fail "hrPrinterDetectedErrorState should be noPaper+doorOpen+offline"
echo; echo "== DLE EOT 1/2/4 over the network"
printf "\020\004\001\020\004\002\020\004\004" | nc -w 1 "$P.50" 9100 | od -An -tx1
echo; echo "ALL DISCOVERY CHECKS PASSED ('"$DRIVER"')"
'
