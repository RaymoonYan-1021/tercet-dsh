/** 记进项目记忆之前认密码、密钥：真的要拦住，正经提到“密码”“token”的一句不能拦。假的钥匙都是现拼的，不是谁真用的。 */
import { describe, expect, it } from 'vitest'
import { looksSecret } from './secret.js'

const long = (n: number) => 'aB3dE5fG7hJ9kL2mN4pQ6rS8tV0wX1yZ'.repeat(4).slice(0, n)
const YES = [
  '密码是 abc123', '测试账号 test@example.com，密码 test1234', '数据库账号 root 密码 Abc@12345', '后台密码：Xk29pq!', '登录密码改成 hunter2x', '密码（测试环境）：Qw3rty99', '密码是 123456', 'password: hunter2x', 'the admin password is Xk29pq', 'DB_PASSWORD=S3cretValue', '"password": "p4ssW0rd!"', 'pwd=let#mein', '开机口令设为 20261226a',
  '密码是 Abc/123456', '密码：Summer-2024', '数据库密码改成了 Xk29pq77', '密码就是 Xk29pq77', '密码现在是 Xk29pq77', '密码 = correct-horse-7', '账号密码 admin/Admin@123', '账号 admin/Xk29pq77', '测试账号：test 密码：admin888', 'root 的密码为Xk29.pq77', 'DB_PASS=Xk29pq77', '密码是 Tr0ub4dor.xyz', '密码：Pass_2024',
  'aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYzEXAMPLEKEY', 'AccessKeySecret: Ab3dEf5hIj7kLm9nOp1qRs3tUv5wXy', '密钥：K7MD/bPxR+fiCYzEXAMPLEKEY99=', '密钥是 3f2b8c1d-9e4a-4b7c-8d2e-1a2b3c4d5e6f', '云端 key：9f8e7d6c5b4a3210', 'Cookie: session=9f8e7d6c5b4a32109f8e7d6c5b4a3210', '6123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw',
  'api key 是 9f8e7d6c5b4a', 'apiKey: "k9f8e7d6c5"', 'access_key=LTAI5tAbc123', '令牌是 t0ken9x8y7z', 'secret = a1b2c3d4e5', 'token：ab12cd34ef',
  '后台登录密码是 Zhang2024', '管理员口令：Hx@8812', '数据库密码为 root@1234', 'redis 密码 r3d1sP4ss', 'wifi 密码是 88886666', 'export DB_PASSWORD="Qm7xVb92"', 'TENCENT_SECRET_KEY=q8W3eR5tY7uI9oP1aS', 'api_key: "4f9a1c7e2b8d6035"', '阿里云 AccessKey Secret 是 7hGd8Kq2LmZx9Vb3Nc4Wp5Rt', 'redis://:p4ssw0rd@10.0.0.2:6379', '密码还是 Aa123456', '默认密码 Aa123456', '密码：zhangsan123', 'passwd: 1qaz2wsx',
  'mysql -uroot -pXk29pq77 shop', 'mysqldump -h db1 -uroot -p123456 shop > a.sql', 'redis-cli -h r1 -a Xk29pq77 ping',
  '用 sk-' + long(24) + ' 调接口', 'sk-proj-' + long(40), 'sk-ant-api03-' + long(40), 'ghp_' + long(36), 'github_pat_' + long(22) + '_' + long(40), 'glpat-' + long(20), 'xox' + 'b-123456789012-123456789012-' + long(24), 'AKIA' + 'IOSFODNN7EXAMPLE', 'AIza' + long(35), 'hf_' + long(34), 'npm_' + long(36),
  'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.' + long(30), 'Authorization: Bearer ' + long(28), 'Basic ' + 'dXNlcjE6cGFzc3dvcmQx',
  '连接串 postgres://app:S3cretPw@db.local/main', 'mongodb://root:123456@localhost:27017', '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA7bq0', '签名用这个：' + long(44),
]
const NO = [
  '密码规则要写进文档', '密码是必填的', '密码长度至少 8 位', '密码为 8 位以上，含大小写', '密码：6-16 位', '验证码是 6 位数字', '验证码改成 4 位', '默认密码不要写死在代码里', '密码用 bcrypt 存', '密码改成 sha256 加盐', '密码是 2026 年统一换的', '密码放在 1Password 里', '密码是 1Password 里那一条', '密码错误要提示剩余次数', '重置密码后要重新登录', '不要用 password123 这种弱密码', '改密码接口是 POST /api/user/password', '密码框的 id 改成 login-pwd-2',
  'token 是放在请求头里的', 'token：放在 Authorization 头里', 'token 是 JWT（HS256）', '令牌改成 oauth2', 'token 上限是 200000', 'max_tokens: 4096', 'token = 8192 就够了', '一共用了 token：1234567', 'token 有效期是 7200 秒', '密钥从环境变量 DS_API_KEY_2 读', 'api key 是 DS_API_KEY_2 这个环境变量', 'secret: process.env.SECRET_V2', 'apiKey: config.keys.main2', '密钥放在 .env.local，不要提交', '私钥是 certs/dev2.pem 那个文件', 'k8s 的 secret 是 db-cred-2', 'password: ${DB_PASS1}', '密码：<你的密码1>',
  '登录 token 改成 httpOnly+Secure 的 cookie', '密钥是 HMAC-SHA256', '密码是 bcrypt(cost=12) 哈希存的', '密码为 md5+salt', 'token 是 access+refresh 两个', 'access token 是 2hours 过期', '密码是 base64(sha256(pwd)) 之后再传', 'token 是 jwt,rs256 签名', 'token: string|null', '令牌为 15min 过期', '密码：a-zA-Z0-9 组合', 'token=user_id+timestamp', 'token 是 user_id:exp2 拼出来的', '密码是 SHA256+盐',
  'secret：k8s-secret/db', '验证码是 4-6 位', '验证码：1234 是测试环境写死的', '密码 20 位', '密码 2024 版规则', '密码正则是 ^[A-Za-z0-9]{8,16}$', 'token: x-auth-token2', '密钥是 RSA2048', '密钥为 RSA/2048', '密码是 pbkdf2:sha256', '密钥是 16bytes', 'token 是 32位hex', 'token 是 sha256(uid+ts)', 'password is hash(md5)', 'token：用 crypto.randomBytes(32) 生成', '密钥是 crypto.randomBytes(32) 生成的', '密钥是 secp256k1 曲线上的',
  '密码：config.db2.password 里读', '密码是 config/db2/password 这一项', '密码是 min_length=8', '密码 login2 页面也要改', '缓存 key 是 user:{id}:v2', '主键 key：order_id2', '登录 cookie 是 sid2', '账号 test/user2 都能登录', '密码是 admin2@example.com 那个人管的',
  '密码是用户手机号后6位', '密码：前端先加密再传，后端再加盐', '改密码要二次验证，10 分钟内有效', '密码 hash 存在 users.password_hash2 字段', 'token 存 localStorage 的 auth_token_v2', 'token 用 HS256 签，30min 过期', '密钥：由 KMS 管，每 90 天换一次', 'api key 放在 GitHub Secrets 里，名字是 DEEPSEEK_API_KEY', 'secret 是 deploy-key-prod-2', 'cookie 是 SameSite=Lax; HttpOnly', 'token 是 Base64Url 编码的', 'access token 改成 opaque 的，不用 jwt',
  'password: { type: string, minLength: 8 }', 'password=xxxxxx 这种写法不要出现', '密码：******', '验证码为 6 位', '密码是 AES-256-GCM 加密的', '密码字段叫 passwd2', '密钥长度是 4096', 'Token 数是 200000', 'key 是 projectId+branchName2', '缓存 key：v2:user:123', '账号 a/b 测试各一套', '密码是 PBKDF2-HMAC-SHA512', '密码为 utf8mb4_bin 排序', '登录 session 是 7days', 'secret=change-me-please', 'apiKey: ENV.MAIN_KEY2', '私钥是 ~/.ssh/id_ed25519', 'cookie：theme=dark2', '令牌桶是 100/s',
  // 验证码过一会儿就没用了，写死的那种是测试环境的说明：都不拦
  '验证码 482913', '验证码 123456 只在 dev 环境放行', '口令是 kebab-case2 这种格式', 'key：userId2orderId 的映射', 'mysql -uroot -p$DB_PASS1', 'mysql -h db1 -P3306 -uroot -p', 'mysql --port=3306 -uroot', 'redis-cli -a "$REDIS_PASS1"', 'redis-cli -p 6379 ping',
  // 只有字母的认不出来（分不清是密码还是一个词），宁可漏掉
  '密码是 letmein', '密码是qwerty', 'The password is required!', 'The password is required', 'password is at least 8 chars', 'Set PIN to 4 digits', 'use bearer authentication for all endpoints', 'basic functionality-first approach', 'Passwords are hashed with argon2id', '连接串格式是 postgres://user:password@host:5432/db', '接口文档在 https://example.com/d/' + long(40),
  '发版跑 npm-run-build-all-packages', '索引叫 pk_users_by_created_at_desc', '用 sk-learn-something-long-name', '提交号 9fceb02d0ae598e95dc970b74767f19372d61af8', '函数 getUserProfileV2ResponseSchemaValidator 不要改名', '证书开头是 -----BEGIN PRIVATE KEY----- 那一行', '版本固定在 node@18.17.0', '提交说明用中文写', '测试前要先建库，跑 init.sql', '端口改成 8080', '',
]
describe('像不像密码、密钥', () => {
  it.each(YES)('拦：%s', (text) => { expect(looksSecret(text)).toBe(true) })
  it.each(NO)('不拦：%s', (text) => { expect(looksSecret(text)).toBe(false) })
  it('一大段详情里夹着一个，也认得出；很长的正经详情不慢', () => {
    const story = '先建库，再跑测试。密码规则见文档，token 放在请求头里。'.repeat(140); expect(looksSecret(story)).toBe(false); expect(looksSecret(story + '密码：Xk29pq77' + story)).toBe(true)
    const at = Date.now(); for (const odd of ['a'.repeat(4000), '密码' + ' '.repeat(4000), 'sk-' + 'a-'.repeat(2000), 'a1.'.repeat(1300), '://' + 'a:'.repeat(2000), '密码是' + 'a_'.repeat(2000)]) looksSecret(odd); expect(Date.now() - at).toBeLessThan(1000)
  })
})
