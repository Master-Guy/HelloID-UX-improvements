// The certificates tools: list, and import a PFX or a PEM as HelloID's own form does, against a
// fake portal. The certificate and the password are dummies.

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { type FakeHelloId, type FakeRequest, startFakeHelloId } from './fake-helloid.ts';
import { auditLines, callOk, callTool, logIn, makeConfig, removeDir, resultText, type TestServer, startTestServer, tempDir } from './helpers.ts';

const PEM = '-----BEGIN CERTIFICATE-----\r\nQUJD\r\n-----END CERTIFICATE-----\r\n';
// 32 bytes starting with 0x30, like a DER sequence (not a real PFX)
const PFX = Buffer.concat([Buffer.from([0x30, 0x82, 0x0a, 0x2a]), Buffer.alloc(28, 7)]).toString('base64');
const PASSWORD = 'dummy-pfx-password';
const TOKEN = 'anti-forgery-token-1';

describe('certificate tools', () => {
  let fake: FakeHelloId;
  let dir: string;
  let server: TestServer;
  let client: Client;
  let certificates: Array<{ CertificateGUID: string; Name: string }>;
  let uploads: FakeRequest[];
  let imports: FakeRequest[];
  let converts = true;
  let accepts = true;

  before(async () => {
    fake = await startFakeHelloId();
    fake.portalRoute('GET', '/admin/certificates/import', () => ({
      status: 200,
      headers: { 'Set-Cookie': '__RequestVerificationToken=cookie-part; Path=/' },
      body: `<html><form action="/admin/certificates/import" method="post"><input name="__RequestVerificationToken" type="hidden" value="${TOKEN}" /></form></html>`,
    }));
    fake.portalRoute('GET', '/admin/certificates/validatename', (r) => ({
      status: 200,
      body: certificates.some((c) => c.Name === r.query.get('Name')) ? 'false' : 'true',
    }));
    fake.portalRoute('POST', '/Admin/Certificates/UploadCertificate', (r) => {
      uploads.push(r);
      return converts ? { status: 200, body: JSON.stringify(PEM) } : { status: 200, body: JSON.stringify('') };
    });
    fake.portalRoute('POST', '/admin/certificates/import', (r) => {
      imports.push(r);
      if (!accepts) return { status: 200, body: '<html>form again</html>' };
      certificates.push({ CertificateGUID: `00000000-0000-4000-8000-00000000000${certificates.length + 1}`, Name: new URLSearchParams(r.body).get('Name')! });
      return { status: 302, headers: { Location: '/admin/certificates' }, body: '' };
    });
    fake.portalRoute('GET', '/admin/Certificates/GetAll', () => ({ status: 200, body: { data: certificates, total: certificates.length } }));
    dir = tempDir();
    server = await startTestServer(makeConfig(fake, dir));
    client = await server.connect();
    await logIn(server, client, fake);
  });
  after(async () => {
    await server.close();
    await fake.close();
    removeDir(dir);
  });
  beforeEach(() => {
    certificates = [{ CertificateGUID: '00000000-0000-4000-8000-0000000000aa', Name: 'existing' }];
    uploads = [];
    imports = [];
    converts = true;
    accepts = true;
  });

  it('lists the certificates', async () => {
    const list = await callOk(client, 'helloid_list_certificates', { environment: 'training' });
    assert.deepEqual(list.items, [{ certificateId: '00000000-0000-4000-8000-0000000000aa', name: 'existing' }]);
  });

  it('imports a PFX: converts it, then posts the form with the token, the password and the X.509 text', async () => {
    const result = await callOk(client, 'helloid_import_certificate', { environment: 'training', name: 'demo', pfxBase64: PFX, password: PASSWORD });
    assert.equal(result.name, 'demo');
    assert.equal(result.source, 'pfx');
    assert.match(result.certificateId, /^00000000-/);

    assert.equal(uploads.length, 1);
    assert.match(String(uploads[0]!.headers['content-type']), /^multipart\/form-data; boundary=/);
    assert.ok(uploads[0]!.body.includes(TOKEN));
    assert.ok(uploads[0]!.body.includes(PASSWORD));
    assert.ok(uploads[0]!.body.includes('filename="certificate.pfx"'));

    assert.equal(imports.length, 1);
    const form = new URLSearchParams(imports[0]!.body);
    assert.equal(form.get('__RequestVerificationToken'), TOKEN);
    assert.equal(form.get('Name'), 'demo');
    assert.equal(form.get('rbnUpload'), 'true');
    assert.equal(form.get('password'), PASSWORD);
    assert.equal(form.get('X509Certificate'), PEM);
    assert.match(String(imports[0]!.headers['content-type']), /application\/x-www-form-urlencoded/);
    assert.ok(String(imports[0]!.headers.cookie).includes('__RequestVerificationToken=cookie-part'), 'the anti-forgery cookie is sent back');
  });

  it('never writes the password or the file to the audit log', async () => {
    await callOk(client, 'helloid_import_certificate', { environment: 'training', name: 'audited', pfxBase64: PFX, password: PASSWORD });
    const line = auditLines(dir).filter((l) => l.tool === 'helloid_import_certificate').at(-1)!;
    const text = JSON.stringify(line);
    assert.ok(!text.includes(PASSWORD));
    assert.ok(!text.includes(PFX));
    assert.equal(line.arguments.password, '***');
    assert.match(line.arguments.pfxBase64, /^<\d+ chars, sha256 [0-9a-f]{16}>$/);
  });

  it('imports a PEM as it is, without the converter', async () => {
    const result = await callOk(client, 'helloid_import_certificate', { environment: 'training', name: 'plain', pem: PEM });
    assert.equal(result.source, 'pem');
    assert.equal(uploads.length, 0);
    const form = new URLSearchParams(imports[0]!.body);
    assert.equal(form.get('rbnUpload'), 'false');
    assert.equal(form.get('X509Certificate'), PEM);
  });

  it('refuses a name that exists, both or neither of pfx and pem, a PEM without a certificate, and a non-PFX', async () => {
    const refuse = async (args: Record<string, unknown>, pattern: RegExp) => {
      const result = await callTool(client, 'helloid_import_certificate', { environment: 'training', ...args });
      assert.equal(result.isError, true);
      assert.match(resultText(result), pattern);
    };
    await refuse({ name: 'existing', pem: PEM }, /already a certificate named "existing"/);
    await refuse({ name: 'x' }, /either pfxBase64 or pem/);
    await refuse({ name: 'x', pem: PEM, pfxBase64: PFX }, /either pfxBase64 or pem/);
    await refuse({ name: 'x', pem: 'not a certificate' }, /BEGIN CERTIFICATE/);
    await refuse({ name: 'x', pfxBase64: Buffer.from('this is plain text, not a pfx').toString('base64') }, /not a PFX/);
    assert.equal(imports.length, 0);
  });

  it('refuses when HelloID cannot read the PFX, and says so when the form is shown again', async () => {
    converts = false;
    const unreadable = await callTool(client, 'helloid_import_certificate', { environment: 'training', name: 'bad', pfxBase64: PFX, password: 'wrong' });
    assert.equal(unreadable.isError, true);
    assert.match(resultText(unreadable), /could not read the PFX/);
    assert.equal(imports.length, 0);

    converts = true;
    accepts = false;
    const rejected = await callTool(client, 'helloid_import_certificate', { environment: 'training', name: 'bad2', pfxBase64: PFX });
    assert.equal(rejected.isError, true);
    assert.match(resultText(rejected), /showed the import form again/);
    assert.ok(!resultText(rejected).includes(PASSWORD));
  });
});
