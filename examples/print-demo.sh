#!/usr/bin/env sh
# Prints a small receipt with accents (CP850), a QR code and a CODE128 barcode using
# only printf and nc (netcat).
#
#   sh examples/print-demo.sh [host] [port]
set -eu
HOST="${1:-localhost}"
PORT="${2:-9100}"

URL='https://example.com/pedido/44'
LEN=$(( ${#URL} + 3 ))

TMP=$(mktemp)
trap 'rm -f "$TMP"' EXIT

{
  printf '\033@'                      # ESC @      initialize
  printf '\033t\002'                  # ESC t 2    code page PC850 (Multilingual)
  printf '\033a\001'                  # ESC a 1    center
  printf '\035!\021'                  # GS ! 0x11  double width + height
  printf 'LANCHONETE DEMO\n'
  printf '\035!\000'                  # GS ! 0     normal size
  # "Pão de queijo - Ação" in CP850: ã=0xC6 ç=0x87
  printf 'P\306o de queijo - A\207\306o\n'
  printf '\033a\000'                  # ESC a 0    left
  printf '\033E\001Pedido #44\033E\000\n'
  printf '2x Coxinha            R$ 14,00\n'
  printf '1x Caf\202 expresso      R$  6,00\n'
  printf '\033a\001'
  printf '\035h\120\035w\002\035H\002'  # barcode height 80, module 2, HRI below
  printf '\035k\111\012{BPED00044'    # GS k 73 (CODE128) n=10 "{BPED00044"
  printf '\n'
  # QR code: model 2, size 5, EC level M, store, print
  printf '\035(k\004\000\061\101\062\000'
  printf '\035(k\003\000\061\103\005'
  printf '\035(k\003\000\061\105\061'
  printf "\\035(k\\$(printf '%03o' "$LEN")\\000\\061\\120\\060%s" "$URL"
  printf '\035(k\003\000\061\121\060'
  printf 'Obrigado!\n'
  printf '\033d\004'                  # feed 4 lines
  printf '\035V\001'                  # partial cut
} > "$TMP"

# OpenBSD netcat needs -N to close after sending; traditional netcat uses -q.
if nc -h 2>&1 | grep -q -- ' -N'; then
  nc -N "$HOST" "$PORT" < "$TMP"
else
  nc -q 1 "$HOST" "$PORT" < "$TMP"
fi

echo "sent demo receipt to $HOST:$PORT"
