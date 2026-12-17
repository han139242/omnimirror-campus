import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
/* 加载本机已有 TLS 证书配置，提供 HTTPS 和 MQTT 安全监听使用的证书材料。 */
// 证书目录约定：CAMPUS_TLS_DIR 下放 ca.crt / server.crt / server.key
// 任一文件缺失就返回 null，调用方退回明文模式（本机开发不受影响）。
export function tlsOptions(dir = process.env.CAMPUS_TLS_DIR) {
  if (!dir) return null;
  const key = join(dir, 'server.key');
  const cert = join(dir, 'server.crt');
  const ca = join(dir, 'ca.crt');
  if (!existsSync(key) || !existsSync(cert)) return null;
  const value = { key: readFileSync(key), cert: readFileSync(cert) };
  if (existsSync(ca)) value.ca = readFileSync(ca);
  return value;
}

export const tlsEnabled = (dir = process.env.CAMPUS_TLS_DIR) => Boolean(tlsOptions(dir));
