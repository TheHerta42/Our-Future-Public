import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { listReferenceNames, normalizeReferencePath, previewPdfPage, readReferenceContent, referencePathAllows,
  resolveReferencePath } from './task-references.mjs';

test('reference grants separate listing, file reads, and neighboring directories', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'our-future-reference-'));
  t.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 3 }));
  const directory = join(scratch, '资料');
  const neighboringDirectory = join(scratch, '资料备份');
  const nested = join(directory, 'nested');
  await Promise.all([mkdir(nested, { recursive: true }), mkdir(neighboringDirectory)]);
  const document = join(directory, '正文.txt');
  const pdf = join(nested, '例子.pdf');
  const neighbor = join(neighboringDirectory, '正文.txt');
  const binary = Buffer.from('%PDF-1.4\n%%EOF');
  await Promise.all([writeFile(document, '参考正文'), writeFile(pdf, binary), writeFile(neighbor, '另一个目录')]);

  const scope = await resolveReferencePath(directory + sep, { kind: 'directory' });
  const list = { ...scope, operation: 'list' };
  const read = { ...scope, operation: 'read' };
  assert.deepEqual(await listReferenceNames(list, directory), {
    path: scope.path, names: ['nested', '正文.txt'], truncated: false,
  });
  await assert.rejects(readReferenceContent(list, document), { code: 'REFERENCE_SCOPE_MISMATCH' });
  await assert.rejects(readReferenceContent(read, neighbor), { code: 'REFERENCE_SCOPE_MISMATCH' });
  assert.equal(referencePathAllows(read, 'read', scope.path + sep + '..' + sep + '正文.txt'), false);
  assert.throws(() => normalizeReferencePath('relative.txt'), { code: 'INVALID_REFERENCE_PATH' });
  if (process.platform === 'win32') {
    for (const path of ['C:\\dir\\file.txt:alternate', 'C:\\dir\\NUL.txt', '\\\\.\\C:\\dir']) {
      assert.throws(() => normalizeReferencePath(path), { code: 'INVALID_REFERENCE_PATH' });
    }
  }

  const content = await readReferenceContent(read, document);
  assert.deepEqual(content, { path: join(scope.path, '正文.txt'), mediaType: 'text/plain',
    contentEncoding: 'utf8', content: '参考正文', size: Buffer.byteLength('参考正文'),
    sha256: createHash('sha256').update('参考正文').digest('hex') });
  const pdfContents = await readReferenceContent(read, pdf);
  assert.equal(pdfContents.mediaType, 'application/pdf');
  assert.equal(pdfContents.contentEncoding, 'base64');
  assert.ok(['invalid', 'unavailable'].includes(pdfContents.extraction.status));
  assert.deepEqual(Buffer.from(pdfContents.content, 'base64'), binary);
  const blockedPaths = [join(scope.path, 'nested')];
  await assert.rejects(listReferenceNames(list, directory, { blockedPaths }), { code: 'REFERENCE_SCOPE_FORBIDDEN' });
  await assert.rejects(readReferenceContent(read, pdf, { blockedPaths }), { code: 'REFERENCE_SCOPE_FORBIDDEN' });

  const singleFile = { ...(await resolveReferencePath(document, { kind: 'file' })), operation: 'read' };
  assert.equal((await readReferenceContent(singleFile, document)).content, '参考正文');
  assert.equal(referencePathAllows(singleFile, 'read', pdf), false);
  await assert.rejects(listReferenceNames(singleFile, directory), { code: 'REFERENCE_SCOPE_MISMATCH' });
});

test('approved PDF bytes provide readable text or preserve an explicit binary fallback', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'our-future-pdf-reference-'));
  t.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 3 }));
  const interpreter = process.env.OUR_FUTURE_PDF_PYTHON ?? process.env.CODEX_PRIMARY_RUNTIME_PYTHON ??
    (process.platform === 'win32' ? 'python.exe' : 'python3');
  try {
    execFileSync(interpreter, ['-I', '-B', '-c', 'try:\n import pymupdf\nexcept ImportError:\n import fitz'],
      { stdio: 'ignore' });
  } catch {
    return t.skip('PyMuPDF is not installed in the runtime.');
  }
  const fixture = String.raw`
try:
    import pymupdf
except ImportError:
    import fitz as pymupdf
import sys
doc = pymupdf.open()
page = doc.new_page()
if sys.argv[1] != 'blank':
    page.insert_text((72, 72), 'Readable reference text')
options = dict(encryption=pymupdf.PDF_ENCRYPT_AES_256, owner_pw='owner', user_pw='private') if sys.argv[1] == 'locked' else {}
sys.stdout.buffer.write(doc.tobytes(**options))
`;
  const grant = { ...(await resolveReferencePath(scratch, { kind: 'directory' })), operation: 'read' };
  const readPdf = async mode => {
    const path = join(scratch, `${mode}.pdf`);
    const bytes = execFileSync(interpreter, ['-I', '-B', '-c', fixture, mode], { windowsHide: true });
    await writeFile(path, bytes);
    return { bytes, result: await readReferenceContent(grant, path) };
  };
  const [{ result: readable, bytes: pages }, blank, locked] = await Promise.all([readPdf('text'), readPdf('blank'), readPdf('locked')]);
  const size = { width: 640, height: 480 };
  const page = await previewPdfPage(pages, size);
  assert.deepEqual([page.pdfPage, page.pdfPages, page.text, page.sourceSha256],
    [1, 1, readable.content, readable.sha256]);
  assert.deepEqual([page.png.readUInt32BE(16), page.png.readUInt32BE(20)], [640, 480]);
  assert.equal((await previewPdfPage(blank.bytes, size)).text, '');
  await assert.rejects(previewPdfPage(pages, { ...size, pdfPage: 2 }), { code: 'PDF_PAGE_MISSING' });
  await assert.rejects(previewPdfPage(locked.bytes, size), { code: 'PDF_LOCKED' });
  await assert.rejects(previewPdfPage(Buffer.from('not a document'), size), { code: 'INVALID_PDF' });
  await assert.rejects(previewPdfPage(pages, { ...size, width: 1921 }), { code: 'INVALID_PDF_PREVIEW' });
  await assert.rejects(previewPdfPage(pages, { ...size, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(readable.contentEncoding, 'utf8');
  assert.equal(readable.content, 'Readable reference text');
  assert.deepEqual(readable.extraction, { status: 'extracted', truncated: false });
  for (const [{ bytes, result }, status] of [[blank, 'no_text'], [locked, 'password_required']]) {
    assert.equal(result.contentEncoding, 'base64');
    assert.deepEqual(result.extraction, { status });
    assert.deepEqual(Buffer.from(result.content, 'base64'), bytes);
  }
});

test('links and oversized files cannot disclose reference contents', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'our-future-reference-'));
  t.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 3 }));
  const allowed = join(scratch, 'allowed');
  const other = join(scratch, 'other');
  await Promise.all([mkdir(allowed), mkdir(other)]);
  const document = join(other, '秘密.txt');
  const directoryLink = join(allowed, 'link');
  const hardLink = join(allowed, 'hardlink.txt');
  const tooBig = join(allowed, 'big.txt');
  await Promise.all([writeFile(document, '其他目录的内容'), writeFile(tooBig, Buffer.alloc(1024 * 1024 + 1))]);
  await Promise.all([
    symlink(other, directoryLink, process.platform === 'win32' ? 'junction' : 'dir'),
    link(document, hardLink),
  ]);
  const grant = { ...(await resolveReferencePath(allowed)), operation: 'read' };
  await assert.rejects(resolveReferencePath(directoryLink), { code: 'REFERENCE_UNAVAILABLE' });
  await assert.rejects(listReferenceNames(grant, directoryLink), { code: 'REFERENCE_UNAVAILABLE' });
  await assert.rejects(readReferenceContent(grant, join(directoryLink, '秘密.txt')), { code: 'REFERENCE_UNAVAILABLE' });
  await assert.rejects(readReferenceContent(grant, hardLink), { code: 'REFERENCE_UNAVAILABLE' });
  await assert.rejects(readReferenceContent(grant, tooBig), { code: 'REFERENCE_FILE_TOO_LARGE' });
});
