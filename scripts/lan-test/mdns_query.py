"""Standard multicast mDNS query (source port 5353) for _pdl-datastream._tcp.local; prints every record received."""
import socket, struct, sys, time

def name(n):
    return b"".join(bytes([len(p)]) + p.encode() for p in n.split(".")) + b"\0"

def read_name(buf, off):
    labels, jumped, end = [], False, off
    while True:
        l = buf[off]
        if l == 0:
            off += 1; break
        if l & 0xC0 == 0xC0:
            if not jumped: end = off + 2
            off = ((l & 0x3F) << 8) | buf[off + 1]; jumped = True; continue
        labels.append(buf[off + 1: off + 1 + l].decode()); off += 1 + l
    return ".".join(labels), (end if jumped else off)

q = struct.pack(">HHHHHH", 0, 0, 1, 0, 0, 0) + name("_pdl-datastream._tcp.local") + struct.pack(">HH", 12, 1)
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("", 5353))
LOCAL = sys.argv[1] if len(sys.argv) > 1 else "0.0.0.0"
s.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, socket.inet_aton("224.0.0.251") + socket.inet_aton(LOCAL))
s.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, socket.inet_aton(LOCAL))
s.sendto(q, ("224.0.0.251", 5353))
s.settimeout(0.5)
deadline = time.time() + 3
found = set()
while time.time() < deadline:
    try:
        data, src = s.recvfrom(9000)
    except socket.timeout:
        continue
    _, flags, qd, an, ns, ar = struct.unpack(">HHHHHH", data[:12])
    if not flags & 0x8000: continue
    off = 12
    for _ in range(qd):
        _, off = read_name(data, off); off += 4
    for _ in range(an + ns + ar):
        rname, off = read_name(data, off)
        rtype, rclass, ttl, rdlen = struct.unpack(">HHIH", data[off:off + 10]); off += 10
        rdata = data[off:off + rdlen]
        if rtype == 12: val = read_name(data, off)[0]
        elif rtype == 33: val = "%s:%d" % (read_name(data, off + 6)[0], struct.unpack(">H", rdata[4:6])[0])
        elif rtype == 1: val = socket.inet_ntoa(rdata)
        elif rtype == 16:
            items, i = [], 0
            while i < len(rdata):
                l = rdata[i]; items.append(rdata[i + 1:i + 1 + l].decode()); i += 1 + l
            val = " | ".join(items)
        else: val = rdata.hex()
        off += rdlen
        line = "%s from %s  %s %s = %s" % ("ANSWER", src[0], {12: "PTR", 33: "SRV", 16: "TXT", 1: "A"}.get(rtype, rtype), rname, val)
        if line not in found:
            found.add(line); print(line)
sys.exit(0 if found else 1)
