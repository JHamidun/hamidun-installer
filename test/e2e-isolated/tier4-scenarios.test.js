'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { ROOT, withSandbox, runNode, runNodeSync } = require('./sandbox-harness');
const product = require('./mocks/contract-adapter');
const { runtimePath, runtimeJSON } = require('./tier1-features.test');

// Public test-only TLS identity. Trusted only by child processes in this sandbox.
const TLS_KEY = "-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQDSDFkUFV2Mko2m\nHr2VwLb2wLfOIcMIDVJdtYqwegcIgv/VIGQjRyDyz5+T1nMa28m4W0/6edbNmAHC\nXDrPqzX6JujmWbLXZtPfzdMAILaZz4ZCBEXfFpa+rQU3PRksoLC9Y8ir9+6E45/9\nc5wHeLqYxcwjV7jK731z5IjH8c6hpCZl9vvt8hZtKO6c6pvaUOkyqnku8MgwuLBH\nlzooA+pjDNF3qYyC8q1MamM+iuEqz3FqcFlz7nQjw6JDFPFLhnJahhe36oZoQ03E\nYOaWTMr9YEmAxSdoqraRyT/LhR0Qew5/KbjbHIz1Si2nGdtDOihAZ9GiEWymvI3o\nX2fyKjtjAgMBAAECggEAE8MhpmgUMyOevCBsSeilzjV3ladLiDhopXRtJgl1G/Hn\nTBAOG9uXWAD8zJYComZHZlcBAVnxQcqpb7XpupwrKev7QaDy2J1OFeJxlbN+Op5x\nzUhFoqWnbS0uLnJLKg28UzVOLg/Xmx0nclssNO/A7pq9iB26vy0lKoA39kfj3wU9\nDN1rlpaQf1ajUgkYqBIarMX6A5ndYVmNK7ZD+cQwx9Ne63GxvXGhBZLoPvyekUwf\nR46ZKgKBHarbpwM6kZgjCrcsIrsWNugM48BMflIGZCN14Jmd6EMnCm1c+lynJmS+\nLxYFpru+LrveUou0jMsNO0q2yLyHU2kynaKRDfG7UQKBgQDpbXlU63s3lam8BFg7\nQJ/e9etH15z2YmfKzhNPMu7thCujPbDY7ii1aImc5iiDrILE9gThnwE4OQL82t5g\nyfZHWbio85lwmrvZOQO4H3qr7qvcInKSeJ3bEcZTTYvH1oPj1m5ue9op+aR9cB2U\niLq5jjYQQx/POAjW/4hVchS9tQKBgQDmXB1P0kwP1kmHbkoGNW9+XkQvCJ1EA1Za\n6wyGZkDO3jWDovyOFa/gLMlduWrad0u8fnjj1hpb4PSSZa97dr066SDZORj/ImGE\nKdSTvgtNt4XtKIlIDSbgaqeGnkpQM2j8KoIhke+6USwUbAtX5XGlvBPxOPEdOjOW\nvXI86ReDtwKBgC+e79PNPpP2amw7Dqz34CWiUd+UMydop/gN1o6fu3KlNinVWhDH\ndXKc4wYpRjamqP75mcFVqPAJYXyoQhnI2f9wZGXDXJhGWPBV21ZixanxxQnh1THg\nfYPFuoogFdYtAzcl9d2AUt+hWFdm2gIFauKUCp+CsiiaK+OAuhWEcorJAoGAPBhh\nyTYag7MqgXtDMnV0PapH7WE47cpVF+jj3pgEZjNQEKRPcJ21wSzN53Z8qruedXEl\nBoMPY1K/WwXODs5+NUUmPaUIoV6NxBXJkDVu63pqJOGDVtmff8IzLApVZrDSvZ41\nTp6sxJVyg21gVDDWQh9bsH1jYXWSicuoZr2EVecCgYB2/MUcTzX3ZiHtBdqoj7x6\nCq0egyIh3ZIoYk5UaStGVzu/W3wRpVJJMh5Zl7g30pCaf6FwL7+HKoO657Q8if8E\npze4qH2Po8MExGTi2CZeWS7HHwiX1Py0D2NM2XbGV14rMWSeHVk3wtZUCjSr8u09\nLbcijXuFg+lF1q7+Zb5Bqw==\n-----END PRIVATE KEY-----\n";
const TLS_CERT = "-----BEGIN CERTIFICATE-----\nMIIDCzCCAfOgAwIBAgIUJZWwy5/wYd8frWQStI1b8MNJVuYwDQYJKoZIhvcNAQEL\nBQAwJzElMCMGA1UEAwwcaXNvbGF0ZWQtdGVzdC1vbmx5LmxvY2FsaG9zdDAeFw0y\nMDAxMDEwMDAwMDBaFw00MDAxMDEwMDAwMDBaMCcxJTAjBgNVBAMMHGlzb2xhdGVk\nLXRlc3Qtb25seS5sb2NhbGhvc3QwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEK\nAoIBAQDSDFkUFV2Mko2mHr2VwLb2wLfOIcMIDVJdtYqwegcIgv/VIGQjRyDyz5+T\n1nMa28m4W0/6edbNmAHCXDrPqzX6JujmWbLXZtPfzdMAILaZz4ZCBEXfFpa+rQU3\nPRksoLC9Y8ir9+6E45/9c5wHeLqYxcwjV7jK731z5IjH8c6hpCZl9vvt8hZtKO6c\n6pvaUOkyqnku8MgwuLBHlzooA+pjDNF3qYyC8q1MamM+iuEqz3FqcFlz7nQjw6JD\nFPFLhnJahhe36oZoQ03EYOaWTMr9YEmAxSdoqraRyT/LhR0Qew5/KbjbHIz1Si2n\nGdtDOihAZ9GiEWymvI3oX2fyKjtjAgMBAAGjLzAtMBoGA1UdEQQTMBGHBH8AAAGC\nCWxvY2FsaG9zdDAPBgNVHRMBAf8EBTADAQH/MA0GCSqGSIb3DQEBCwUAA4IBAQAb\nRBRfWI/eCMLGJOH3aXjigVLG9PxRTFzErzkEwAIM4ERq+Am8s2iB9slFMSZ0L63N\n4DK3YkQUiomZX/TDW99OUC29XxHUvFxowKOhdnPxt4XG9lO8qwaS2aQwYRwqI/nS\n+yi3pVZKaCWd9Masfza5C1ZJG1GQ8HzYmCUymOFAp4kchp+Afjtis72T2lByFzqX\nn+wCP6PgKfKPRSppUDE9Pvx+1lMCuOFYgWuK1DWHxmtBqUH3sBvOxxTSRuEFhye8\nbEMLf/l1eieJSE3Tj6DKXtsz0wyCu8J6dX0H4vZo55MZrKwRdXnaniNXbFxv8B9Y\n1uR801/GodTEqgRqs5Id\n-----END CERTIFICATE-----\n";

async function withProviderMock(sandbox, provider, fn, status = 200) {
  const requests = [], sockets = new Set();
  const server = https.createServer({ key: TLS_KEY, cert: TLS_CERT }, (request, response) => {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      let body;
      try { body = JSON.parse(raw); } catch { response.writeHead(400); response.end('invalid request JSON'); return; }
      requests.push({ method: request.method, url: request.url, headers: request.headers, body });
      if (status !== 200) {
        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'fixture provider refused request' } }));
      } else if (body.stream) {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.write(': keep-alive\n\n');
        response.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: 'Проверка' } }] }) + '\n\n');
        response.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Привет из локального сервера 🚀' } }] }) + '\n\n');
        response.end('data: [DONE]\n\n');
      } else {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Привет из локального сервера 🚀', reasoning_content: 'Проверка' } }] }));
      }
    });
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.on('clientError', (_error, socket) => socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'));
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const endpoint = `https://127.0.0.1:${server.address().port}/v1/chat/completions`;
    const caFile = path.join(sandbox.paths.configDir, 'localhost-test-ca.pem');
    fs.writeFileSync(caFile, TLS_CERT);
    sandbox.env.NODE_EXTRA_CA_CERTS = caFile;
    const configFile = path.join(sandbox.paths.userProfile, '.ai-driverpack', provider, 'config.json');
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify({ apiKey: 'test-local-key-only', baseUrl: endpoint,
      model: 'fixture-model', reasonerModel: 'fixture-model', thinking: false }));
    return await fn({ requests, configFile, endpoint });
  } finally {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

function getTier4Tests() {
  const tests = [];
  const add = (id, featureId, name, fn) => tests.push({ id, tier: 4, featureId, name,
    fn: () => withSandbox(id, fn) });
  for (const provider of ['deepseek', 'kimi']) {
    add(`T4.${provider}.https`, provider === 'deepseek' ? 'F07' : 'F08', `${provider} CLI sends a real HTTPS POST to loopback and prints the Cyrillic reply`, async sandbox => {
      await withProviderMock(sandbox, provider, async ({ requests }) => {
        const child = await runNode(sandbox, runtimePath(provider + '-agent'), ['Привет, проверь код']);
        assert.equal(child.status, 0, child.stderr);
        assert.match(child.stdout, /Привет из локального сервера 🚀/);
        assert.equal(requests.length, 1);
        const request = requests[0];
        assert.equal(request.method, 'POST');
        assert.equal(request.url, '/v1/chat/completions');
        assert.equal(request.headers.authorization, 'Bearer test-local-key-only');
        assert.equal(request.body.model, 'fixture-model');
        assert.ok(request.body.messages.some(m => m.role === 'user' && m.content === 'Привет, проверь код'));
        assert.ok(!child.stdout.includes('test-local-key-only'));
      });
    });
    add(`T4.${provider}.error`, provider === 'deepseek' ? 'F07' : 'F08', `${provider} CLI fails honestly when loopback provider returns HTTP 401`, async sandbox => {
      await withProviderMock(sandbox, provider, async ({ requests }) => {
        const child = await runNode(sandbox, runtimePath(provider + '-agent'), ['test rejection']);
        assert.notEqual(child.status, 0);
        assert.equal(requests.length, 1);
        assert.match(child.stderr, /fixture provider refused request|401/);
        assert.ok(!child.stderr.includes('test-local-key-only'));
      }, 401);
    });
    add(`T4.${provider}.key`, provider === 'deepseek' ? 'F07' : 'F08', `${provider} set-key writes only its sandbox profile and does not echo the key`, sandbox => {
      const secret = 'test-local-secret-not-a-credential';
      const child = runNodeSync(sandbox, runtimePath(provider + '-agent'), ['set-key', secret]);
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr);
      assert.ok(!(child.stdout + child.stderr).includes(secret));
      const file = path.join(sandbox.paths.userProfile, '.ai-driverpack', provider, 'config.json');
      assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).apiKey, secret);
    });
  }
  add('T4.memory.supersedes', 'F13', 'Memory CLI supersedes a note across processes and preserves both files', sandbox => {
    const old = runtimeJSON(sandbox, ['remember', '--slug', 'old-note', '--content', 'marker outdated guidance']);
    const current = runtimeJSON(sandbox, ['remember', '--slug', 'current-note', '--content', 'marker corrected guidance', '--supersedes', old.slug]);
    const recall = runtimeJSON(sandbox, ['recall', 'marker']);
    assert.ok(recall.layer2_notes.some(note => note.slug === current.slug));
    assert.ok(!recall.layer2_notes.some(note => note.slug === old.slug));
    assert.ok(fs.existsSync(old.path));
    assert.equal(runtimeJSON(sandbox, ['stats']).layers.L2_notesCount, 2);
  });
  add('T4.diagnostics.bridge', 'F12,F13,F15', 'Real preload calls real decision, memory, explanation and Nika through async IPC boundary', async () => {
    product.memory.initMemory();
    const nika = product.freshNika();
    const { exposed } = product.loadPreload(async (channel, payload) => {
      switch (channel) {
        case 'nika-diagnose-log-entry': return product.decision.diagnoseLogEntry(payload.line, payload.history, payload.options);
        case 'nika-query-memory': return product.memory.queryMemory(payload.query, payload.layer);
        case 'memory-record': return product.memory.recordMemory(payload);
        case 'memory-stats': return product.memory.getMemoryStats();
        case 'nika-explain-failure': return product.failureExplain.explainFailure(payload);
        case 'nika-ask': return nika.askNika(payload);
        default: throw new Error(`Unexpected channel ${channel}`);
      }
    });
    const api = exposed.NikaDiagnostics;
    assert.equal(await api.recordMemory({ type: 'trajectory', payload: { symptom: 'python_lock', summary: 'Close editor before retry', rootCause: 'Editor held the executable' } }), true);
    const diagnosis = await api.diagnoseLogEntry('Error: EBUSY: file locked, unlink python.exe', [], { platform: 'win32' });
    assert.equal(diagnosis.actionId, 'release_file_lock');
    const remembered = await api.queryMemory(diagnosis.category, 4);
    assert.match(JSON.stringify(remembered), /Close editor before retry/);
    assert.ok((await api.getMemoryStats()).layer4Trajectories > 0);
    const explanation = await api.explainFailure({ code: '1', rawLog: 'Error: EBUSY: file locked, unlink python.exe', lang: 'en' });
    assert.equal(explanation.quickActionId, 'release_file_lock');
    const reply = await api.askNika({ question: 'Error: EBUSY: file locked, unlink python.exe', lang: 'en' });
    assert.equal(reply.suggestedActionId, 'release_file_lock');
  });
  add('T4.packaged.gate', 'F06,F17', 'Packed verifier CLI rejects every missing/empty runtime despite valid vendor hashes', sandbox => {
    const packed = require('../../tools/verify-packed-vendor');
    const resources = path.join(sandbox.paths.root, 'resources');
    const vendor = path.join(resources, 'vendor');
    fs.mkdirSync(path.join(vendor, 'apps'), { recursive: true });
    const data = Buffer.from('fixture vendor artifact');
    fs.writeFileSync(path.join(vendor, 'apps', 'fixture.bin'), data);
    fs.writeFileSync(path.join(vendor, 'checksums.json'), JSON.stringify({ files: {
      'fixture.bin': { sha256: crypto.createHash('sha256').update(data).digest('hex'), bytes: data.length }
    } }));
    const files = ['versions.json', ...['deepseek-agent', 'kimi-agent', 'ai-memory-runtime'].map(n => `ai-driverpack/runtimes/${n}.mjs`)];
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(resources, file)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, 'src', file), path.join(resources, file));
    }
    const verify = () => runNodeSync(sandbox, path.join(ROOT, 'tools', 'verify-packed-vendor.js'), [vendor]);
    assert.equal(verify().status, 0);
    assert.equal(packed.verify(vendor).runtimeResources.checked, 4);
    for (const file of files) {
      const target = path.join(resources, file);
      fs.rmSync(target);
      let result = verify();
      assert.ifError(result.error);
      assert.equal(result.status, 1, result.stderr);
      assert.ok(result.stderr.includes(file));
      fs.writeFileSync(target, '');
      result = verify();
      assert.equal(result.status, 1, result.stderr);
      fs.copyFileSync(path.join(ROOT, 'src', file), target);
    }
    assert.equal(verify().status, 0);
  });
  return tests;
}
module.exports = { getTier4Tests, withProviderMock };
