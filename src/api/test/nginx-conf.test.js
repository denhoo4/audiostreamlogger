/**
 * Smoke test of the frontend nginx.conf (the real proof is `nginx -t` in the
 * built image and the e2e script): guards the directives the login wall
 * depends on so an accidental edit fails fast.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const conf = fs.readFileSync(
    path.join(__dirname, '..', '..', 'frontend', 'nginx.conf'),
    'utf8'
);

test('forwarded host/proto maps preserve a TLS proxy value', () => {
    assert.match(conf, /map \$http_x_forwarded_host\s+\$fwd_host/);
    assert.match(conf, /map \$http_x_forwarded_proto\s+\$fwd_proto/);
    assert.match(conf, /proxy_set_header X-Forwarded-Host \$fwd_host;/);
    assert.match(conf, /proxy_set_header X-Forwarded-Proto \$fwd_proto;/);
});

test('/audio/ is guarded by auth_request and the check is internal', () => {
    assert.match(conf, /location \/audio\/ \{[^}]*auth_request \/_auth_check;/);
    assert.match(conf, /location = \/_auth_check \{\s*internal;/);
    assert.match(conf, /location \/internal\/ \{ return 404; \}/);
});

test('oidc callback block has no access log', () => {
    assert.match(conf, /location \/auth\/app\/oidc\/ \{\s*access_log off;/);
});

test('no static proxy_pass to the api and no public /internal/ proxy', () => {
    assert.ok(!conf.includes('proxy_pass http://api:3000'));
    assert.match(conf, /set \$api_upstream http:\/\/api:3000;/);
    const internalBlock = conf.match(/location \/internal\/ \{[^}]*\}/)[0];
    assert.ok(!internalBlock.includes('proxy_pass'));
});

test('/api/ keeps SSE settings', () => {
    const block = conf.match(/location \/api\/ \{[^}]*\}/)[0];
    assert.match(block, /proxy_buffering off;/);
    assert.match(block, /proxy_read_timeout 1h;/);
});
test('/video/ mirrors /audio/: auth_request, no listing, private cache, alias to the video volume', () => {
    const block = conf.match(/location \/video\/ \{[^}]*\}/)[0];
    assert.match(block, /auth_request \/_auth_check;/);
    assert.match(block, /alias \/usr\/src\/app\/video\/;/);
    assert.match(block, /autoindex off;/);
    assert.match(block, /add_header Cache-Control "private" always;/);
});
