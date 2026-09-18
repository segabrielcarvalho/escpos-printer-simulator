#!/usr/bin/env python3
"""Prints a demonstration receipt to a network ESC/POS printer (real or simulated).

    python3 examples/print_demo.py [host] [port] [columns]
    python3 examples/print_demo.py localhost 9100 48

Standard library only. Text is encoded as CP860 (Portuguese) and selected with ESC t 3.
Also shows how to read the printer status with DLE EOT before printing.
"""
import socket
import sys

HOST = sys.argv[1] if len(sys.argv) > 1 else "localhost"
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 9100
COLUMNS = int(sys.argv[3]) if len(sys.argv) > 3 else 48

ESC, GS, DLE, LF = b"\x1b", b"\x1d", b"\x10", b"\n"


def text(s: str) -> bytes:
    return s.encode("cp860", errors="replace")


def line(s: str = "") -> bytes:
    return text(s) + LF


def cols(left: str, right: str) -> bytes:
    return line(left + " " * max(1, COLUMNS - len(left) - len(right)) + right)


def qr(data: str, size: int = 5) -> bytes:
    payload = data.encode("utf-8")
    n = len(payload) + 3
    return (
        GS + b"(k\x04\x00\x31\x41\x32\x00"           # model 2
        + GS + b"(k\x03\x00\x31\x43" + bytes([size])  # module size
        + GS + b"(k\x03\x00\x31\x45\x31"             # error correction M
        + GS + b"(k" + bytes([n & 0xFF, n >> 8]) + b"\x31\x50\x30" + payload  # store
        + GS + b"(k\x03\x00\x31\x51\x30"             # print
    )


def ean13(digits: str) -> bytes:
    return GS + b"h\x50" + GS + b"w\x02" + GS + b"H\x02" + GS + b"k" + bytes([67, len(digits)]) + digits.encode()


def status(sock: socket.socket) -> dict:
    """Asks DLE EOT 1..4 and decodes the answer like a POS application would."""
    replies = []
    for n in (1, 2, 3, 4):
        sock.sendall(DLE + b"\x04" + bytes([n]))
        replies.append(sock.recv(1)[0])
    return {
        "offline": bool(replies[0] & 0x08),
        "cover_open": bool(replies[1] & 0x04),
        "paper_out": bool(replies[1] & 0x20),
        "cutter_error": bool(replies[2] & 0x08),
        "paper_near_end": bool(replies[3] & 0x0C),
        "raw": " ".join(f"{b:02x}" for b in replies),
    }


receipt = b"".join([
    ESC + b"@",
    ESC + b"t\x03",                      # PC860 Portuguese
    ESC + b"a\x01", GS + b"!\x11", ESC + b"E\x01", line("CAFÉ SIMULAÇÃO"), GS + b"!\x00", ESC + b"E\x00",
    line("Rua das Acácias, 123 - São João"),
    ESC + b"a\x00", line("=" * COLUMNS),
    GS + b"B\x01", text(" PEDIDO #0043 "), GS + b"B\x00", line("  Retirada no balcão"),
    line("-" * COLUMNS),
    cols("1x Pão na chapa", "R$ 7,00"),
    cols("1x Suco de maçã", "R$ 9,50"),
    ESC + b"M\x01", line("   obs: sem açúcar"), ESC + b"M\x00",
    line("-" * COLUMNS),
    GS + b"!\x01", ESC + b"E\x01", cols("TOTAL", "R$ 16,50"), GS + b"!\x00", ESC + b"E\x00",
    ESC + b"-\x01", line("Pagamento: Pix"), ESC + b"-\x00",
    ESC + b"a\x01", ean13("789123456789"), LF,
    qr("https://example.com/pedido/0043"),
    line("Obrigado pela preferência!"),
    ESC + b"d\x04",
    GS + b"V\x42\x00",                   # feed + partial cut
])

with socket.create_connection((HOST, PORT), timeout=5) as sock:
    st = status(sock)
    print(f"printer status: {st}")
    if st["offline"]:
        sys.exit("printer is offline (cover open / no paper / error) - not printing")
    sock.sendall(receipt)
    print(f"sent {len(receipt)} bytes to {HOST}:{PORT}")
