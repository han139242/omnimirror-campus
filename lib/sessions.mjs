import { randomBytes,createHash } from 'node:crypto';
/* 平台登录会话层。持久化的是令牌摘要与有效期，以此核对每次网页请求。 */
/* 生成、验证和撤销配对会话。重启后仍可按保存的有效期验证已配对浏览器。 */ export class Sessions {
  constructor(db,{now=()=>Date.now()}={}){this.db=db;this.now=now;db.exec('CREATE TABLE IF NOT EXISTS paired_sessions(hash TEXT PRIMARY KEY,created INTEGER NOT NULL,expires INTEGER NOT NULL)');}
  hash(token){return createHash('sha256').update(token).digest('hex');}
  issue(remember=false){
    const token=randomBytes(24).toString('hex'),created=this.now(),maxAge=remember?30*86400:12*3600;
    this.db.prepare('DELETE FROM paired_sessions WHERE expires<=?').run(created);
    this.db.prepare('INSERT INTO paired_sessions VALUES(?,?,?)').run(this.hash(token),created,created+maxAge*1000);
    return {token,maxAge};
  }
  actor(token){
    if(typeof token!=='string'||!/^[a-f0-9]{48}$/.test(token))return null;
    const hash=this.hash(token),row=this.db.prepare('SELECT expires FROM paired_sessions WHERE hash=?').get(hash);
    return row&&row.expires>this.now()?'owner:'+hash.slice(0,24):null;
  }
  revoke(token){if(typeof token==='string')this.db.prepare('DELETE FROM paired_sessions WHERE hash=?').run(this.hash(token));}
}
