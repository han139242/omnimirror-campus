"""生成一套自签名证书：CA + 服务器证书（含 IP SAN）+ 客户端证书。

用法：
  python tools/make_certs.py --out certs --host 127.0.0.1 --ips 192.0.2.10,192.0.2.11

生成后：
  平台启动时设置 CAMPUS_TLS_DIR=certs 即启用 HTTPS + MQTTS
  设备端 config.json 的 mqtt 段加 tls.ca / tls.cert / tls.key 指向对应文件
"""
import argparse
import datetime
import ipaddress
import pathlib
import sys
# 生成此项目本地联调所需的 TLS 证书，支持为指定主机配置身份信息。
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))

try:
    from cryptography import x509
    from cryptography.x509.oid import NameOID, ExtendedKeyUsageOID
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
except ImportError:
    raise SystemExit("需要 cryptography：pip install cryptography")


def name(common):
    return x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, common)])

# 按 CA、客户端或服务端用途设置有效期和证书扩展，再用指定签名密钥签发。
def build(subject, issuer, key, signing_key, days, ca=False, client=False, hosts=None):
    now = datetime.datetime.now(datetime.timezone.utc)
    builder = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=5))
        .not_valid_after(now + datetime.timedelta(days=days))
        .add_extension(x509.BasicConstraints(ca=ca, path_length=None), critical=True)
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .add_extension(
            x509.AuthorityKeyIdentifier(
                key_identifier=x509.SubjectKeyIdentifier.from_public_key(signing_key.public_key()).digest,
                authority_cert_issuer=None,
                authority_cert_serial_number=None,
            ),
            critical=False,
        )
    )
    if ca:
        builder = builder.add_extension(
            x509.KeyUsage(
                digital_signature=True, content_commitment=False, key_encipherment=False,
                data_encipherment=False, key_agreement=False, key_cert_sign=True,
                crl_sign=True, encipher_only=False, decipher_only=False,
            ),
            critical=True,
        )
    else:
        eku = ExtendedKeyUsageOID.CLIENT_AUTH if client else ExtendedKeyUsageOID.SERVER_AUTH
        builder = builder.add_extension(x509.ExtendedKeyUsage([eku]), critical=False)
        if not client and hosts:
            alt = []
            for host in hosts:
                try:
                    alt.append(x509.IPAddress(ipaddress.ip_address(host)))
                except ValueError:
                    alt.append(x509.DNSName(host))
            builder = builder.add_extension(x509.SubjectAlternativeName(alt), critical=False)
    return builder.sign(signing_key, hashes.SHA256())


def write(path, data):
    path.write_bytes(data)
    try:
        path.chmod(0o600)
    except OSError:
        pass
    print(f"写入 {path}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="certs")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--ips", default="127.0.0.1,::1")
    ap.add_argument("--days", type=int, default=825)
    args = ap.parse_args()

    out = pathlib.Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    def rsa_key():
        return rsa.generate_private_key(public_exponent=65537, key_size=2048)

    def sans(text):
        return [item.strip() for item in text.split(",") if item.strip()]

    def pem_key(key):
        return key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.TraditionalOpenSSL,
            serialization.NoEncryption(),
        )

    ca_key = rsa_key()
    ca_cert = build(name("Xiaojing Campus Local CA"), name("Xiaojing Campus Local CA"), ca_key, ca_key, args.days, ca=True)
    write(out / "ca.key", pem_key(ca_key))
    write(out / "ca.crt", ca_cert.public_bytes(serialization.Encoding.PEM))

    hosts = [args.host] + sans(args.ips)
    server_key = rsa_key()
    server_cert = build(name(args.host), ca_cert.subject, server_key, ca_key, args.days, hosts=hosts)
    write(out / "server.key", pem_key(server_key))
    write(out / "server.crt", server_cert.public_bytes(serialization.Encoding.PEM))

    client_key = rsa_key()
    client_cert = build(name("campus-device"), ca_cert.subject, client_key, ca_key, args.days, client=True)
    write(out / "device.key", pem_key(client_key))
    write(out / "device.crt", client_cert.public_bytes(serialization.Encoding.PEM))

    print(f"完成：{out.resolve()}")
    print("平台：CAMPUS_TLS_DIR=" + str(out.resolve()))
    print("设备：config.json 里 mqtt.tls = {ca, cert, key} 指向 ca.crt / device.crt / device.key")


if __name__ == "__main__":
    main()
