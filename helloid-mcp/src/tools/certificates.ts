// Certificates (HelloID's Certificates page): list them, and import one.
//
// HelloID only takes X.509 certificates as PEM text ("-----BEGIN CERTIFICATE-----"). Its import
// form has an upload for a PFX: the page sends the file (and its password) to UploadCertificate,
// which answers with the PEM text, and puts that in the form. This does the same, in three
// requests to the portal with the session's cookies:
//   1. GET  /admin/certificates/import        the anti-forgery token
//   2. POST /Admin/Certificates/UploadCertificate   (multipart: files, password, token) the PEM text
//   3. POST /admin/certificates/import        (form: token, Name, rbnUpload, password, X509Certificate)
//      answers 302 to /admin/certificates; a form with a mistake is shown again (200).
// A PEM given as it is skips step 2 (rbnUpload=false).

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { HelloIdHttpError, NotLoggedInError } from '../helloid/client.ts';
import { PORTAL } from '../helloid/endpoints.ts';
import { RefusedError } from '../safety.ts';
import { defineTool, readAnnotations, type ResolvedEnvironment, type ToolGroup } from './helpers.ts';

type Any = any;

const TOKEN_FIELD = /<input[^>]*name="__RequestVerificationToken"[^>]*value="([^"]+)"/i;
const BEGIN_CERTIFICATE = '-----BEGIN CERTIFICATE-----';

export interface Certificate {
  certificateId: string;
  name: string;
}

function requireSession(environment: ResolvedEnvironment): void {
  if (!environment.session.loggedIn) throw new NotLoggedInError(environment.name);
}

/** The portal answers a page for a session that is gone with a redirect to the sign-in page. */
function expectPage(status: number, method: string, path: string): void {
  if (status === 302 || status === 401 || status === 403) {
    throw new RefusedError(`Refused: the portal did not take the session (${status} for ${method} ${path}): call helloid_login again.`);
  }
  if (status !== 200) throw new HelloIdHttpError(status, method, path, '');
}

/** The certificates of an environment. */
export async function readCertificates(environment: ResolvedEnvironment, signal?: AbortSignal): Promise<Certificate[]> {
  requireSession(environment);
  const path = `${PORTAL.certificateList}?take=1000&skip=0&page=1&pageSize=1000&virtual=true&_=${Date.now()}`;
  const response = await environment.client.portal(path, { signal });
  expectPage(response.status, 'GET', PORTAL.certificateList);
  let data: Any;
  try {
    data = JSON.parse(response.text);
  } catch {
    throw new Error(`The portal's list of certificates is not JSON (${PORTAL.certificateList}).`);
  }
  return ((data?.data ?? []) as Any[]).map((c) => ({ certificateId: String(c.CertificateGUID), name: String(c.Name) }));
}

export const listCertificates = defineTool({
  name: 'helloid_list_certificates',
  title: 'List certificates',
  description:
    'Lists the certificates on HelloID\'s Certificates page (ID and name; the certificates themselves are never returned). ' +
    'Changes nothing. Works in every mode; needs a login (helloid_login).',
  access: 'read',
  environment: true,
  input: {},
  output: {
    total: z.number(),
    items: z.array(z.object({ certificateId: z.string(), name: z.string() })),
  },
  annotations: readAnnotations,
  async handler(call) {
    const items = await readCertificates(call.environment, call.signal);
    return {
      summary: items.length ? `${items.length} certificate(s): ${items.map((c) => c.name).join(', ')}.` : 'No certificates.',
      structured: { total: items.length, items },
    };
  },
});

/** The PFX as a Buffer; throws when it is not base64 or is empty. */
function decodePfx(base64: string): Buffer {
  const clean = base64.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) throw new RefusedError('Refused: pfxBase64 is not base64.');
  const bytes = Buffer.from(clean, 'base64');
  // A PFX is a DER SEQUENCE (0x30)
  if (bytes.length < 16 || bytes[0] !== 0x30) throw new RefusedError('Refused: pfxBase64 is not a PFX (PKCS#12) file.');
  return bytes;
}

export const importCertificate = defineTool({
  name: 'helloid_import_certificate',
  title: 'Import a certificate',
  description:
    'Imports a certificate on HelloID\'s Certificates page, as its "Import certificate" form does. HelloID only takes X.509 ' +
    'certificates: give a PFX (PKCS#12) as pfxBase64, with its password when it has one (HelloID converts it, as its own page does), ' +
    'or give the X.509 certificate as PEM text in pem (including -----BEGIN CERTIFICATE-----). Refused when the name is already used. ' +
    'Returns the new certificate\'s ID, read back from the list. The certificate and its password are never returned, logged or ' +
    'written to the audit log (only the size and a hash of the file). Needs mode "write" and a login (helloid_login).',
  access: 'write',
  environment: true,
  input: {
    name: z.string().trim().min(1).describe('The name of the certificate in HelloID (must not exist yet)'),
    pfxBase64: z.string().min(1).optional().describe('The PFX file, base64 encoded'),
    password: z.string().optional().describe('The password of the PFX, when it has one'),
    pem: z.string().min(1).optional().describe('Instead of a PFX: the X.509 certificate as PEM text'),
  },
  output: {
    certificateId: z.string().nullable().describe('The ID HelloID gave it (null when it could not be read back)'),
    name: z.string(),
    source: z.enum(['pfx', 'pem']),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  auditArguments(args) {
    const { pfxBase64, password, pem, ...rest } = args as Record<string, unknown>;
    return {
      ...rest,
      ...(typeof pfxBase64 === 'string' ? { pfxBase64: `<${pfxBase64.length} chars, sha256 ${createHash('sha256').update(pfxBase64).digest('hex').slice(0, 16)}>` } : {}),
      ...(typeof pem === 'string' ? { pem: `<${pem.length} chars, sha256 ${createHash('sha256').update(pem).digest('hex').slice(0, 16)}>` } : {}),
      ...(typeof password === 'string' ? { password: '***' } : {}),
    };
  },
  async handler(call, context) {
    const environment = call.environment;
    const { name, pfxBase64, password, pem } = call.args;
    if ((pfxBase64 === undefined) === (pem === undefined)) throw new RefusedError('Refused: give either pfxBase64 or pem, not both and not neither.');
    if (pem !== undefined && !pem.includes(BEGIN_CERTIFICATE)) throw new RefusedError(`Refused: pem has no ${BEGIN_CERTIFICATE} (HelloID only takes X.509 certificates).`);
    const pfx = pfxBase64 !== undefined ? decodePfx(pfxBase64) : undefined;
    requireSession(environment);
    const client = environment.client;

    return context.locks.run(environment.name, async () => {
      // 0. The name must be free (HelloID's own check, as the form does while typing)
      const free = await client.portal(`${PORTAL.certificateName}?Name=${encodeURIComponent(name)}`, { signal: call.signal });
      expectPage(free.status, 'GET', 'validatename');
      if (free.text.trim().toLowerCase() === 'false') throw new RefusedError(`Refused: there is already a certificate named "${name}" in '${environment.name}'.`);

      // 1. The anti-forgery token (and its cookie)
      const form = await client.portal(PORTAL.certificateImport, { signal: call.signal });
      expectPage(form.status, 'GET', PORTAL.certificateImport);
      const token = TOKEN_FIELD.exec(form.text)?.[1];
      if (!token) throw new Error(`The import form of '${environment.name}' has no anti-forgery token: HelloID's page has changed.`);
      const origin = environment.config.baseUrl;
      const headers = { Origin: origin, Referer: origin + PORTAL.certificateImport };

      // 2. A PFX is converted to the X.509 text by HelloID
      let x509 = pem ?? '';
      if (pfx) {
        const upload = new FormData();
        upload.append('password', password ?? '');
        upload.append('__RequestVerificationToken', token);
        upload.append('files', new Blob([new Uint8Array(pfx)], { type: 'application/x-pkcs12' }), 'certificate.pfx');
        const converted = await client.portal(PORTAL.certificateUpload, { method: 'POST', headers, body: upload, signal: call.signal });
        expectPage(converted.status, 'POST', PORTAL.certificateUpload);
        try {
          x509 = JSON.parse(converted.text);
        } catch {
          x509 = converted.text;
        }
        if (typeof x509 !== 'string' || !x509.includes(BEGIN_CERTIFICATE)) {
          throw new RefusedError('Refused: HelloID could not read the PFX (wrong password, or not an X.509 certificate).');
        }
      }

      // 3. The import form
      const body = new URLSearchParams({
        __RequestVerificationToken: token,
        Name: name,
        rbnUpload: pfx ? 'true' : 'false',
        files: '',
        password: pfx ? (password ?? '') : '',
        X509Certificate: x509,
      });
      const saved = await client.portal(PORTAL.certificateImport, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        signal: call.signal,
      });
      const location = saved.headers.get('location') ?? '';
      if (saved.status !== 302 || !/\/admin\/certificates\/?$/i.test(location.split('?')[0]!)) {
        throw new Error(
          saved.status === 200
            ? 'HelloID showed the import form again: it did not accept the certificate or the name.'
            : `HelloID answered ${saved.status}${location ? ` (to ${location})` : ''} for the import of the certificate.`,
        );
      }

      // Read back
      const found = (await readCertificates(environment, call.signal).catch(() => [])).find((c) => c.name === name);
      call.recordChanges([{ item: `certificate "${name}"${found ? ` (${found.certificateId})` : ''}`, before: null, after: { name, source: pfx ? 'pfx' : 'pem' } }]);
      return {
        summary: `Imported the certificate "${name}" in '${environment.name}'${found ? ` (ID ${found.certificateId})` : ' (not found in the list afterwards: check helloid_list_certificates)'}.`,
        structured: { certificateId: found?.certificateId ?? null, name, source: pfx ? ('pfx' as const) : ('pem' as const) },
      };
    });
  },
});

export const certificateTools: ToolGroup = [listCertificates, importCertificate];
