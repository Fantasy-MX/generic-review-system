import { Router } from 'express';
import { h, ok, idempotent } from '../lib/http.mjs';
import { requireManagement, requireSuperAdmin } from '../lib/auth.mjs';
import { clean } from '../lib/util.mjs';
import { notFound, badRequest } from '../lib/errors.mjs';
import { audit } from '../lib/audit.mjs';
import {
  REVIEW_TYPE_TEMPLATES, previewReviewTypeTemplate,
} from '../lib/review-type-templates.mjs';
import {
  listReviewTypes, getReviewType, createReviewType, createVersion, updateVersion,
  validateVersion, publishVersion,
} from '../services/review-type.mjs';

const r = Router();
const admin = requireManagement();
const superAdmin = requireSuperAdmin();

r.get('/', admin, h(async (req, res) => ok(res, { types: await listReviewTypes() })));

r.get('/templates', superAdmin, h(async (req, res) => ok(res, { templates: REVIEW_TYPE_TEMPLATES })));

r.post('/templates/preview', superAdmin, h(async (req, res) => {
  try {
    const out = previewReviewTypeTemplate(clean(req.body?.template, 64), {
      name: clean(req.body?.name, 120),
      objectLabel: clean(req.body?.object_label, 40),
      description: clean(req.body?.description, 500),
      code: clean(req.body?.code, 64),
    });
    ok(res, out);
  } catch (e) { throw badRequest(e.message); }
}));

r.post('/', superAdmin, h(async (req, res) => {
  const out = await idempotent(req, async () => {
    const type = await createReviewType({ code: req.body?.code, name: req.body?.name, description: req.body?.description }, req.account.id);
    await audit(req, { action: 'review_type.create', objectType: 'review_type', objectId: type.id, objectLabel: type.name, detail: { code: type.code } });
    return { type };
  });
  ok(res, out);
}));

r.get('/:code', superAdmin, h(async (req, res) => {
  const data = await getReviewType(clean(req.params.code, 64));
  if (!data) throw notFound('评审类型不存在');
  ok(res, { type: data, versions: data.versions || [] });
}));

r.post('/:code/versions', superAdmin, h(async (req, res) => {
  const out = await idempotent(req, async () => {
    const version = await createVersion(clean(req.params.code, 64), req.body || {}, req.account.id);
    await audit(req, { action: 'review_type.version_create', objectType: 'review_type_version', objectId: version.id, objectLabel: `${req.params.code} v${version.version_no}`, detail: { type_code: req.params.code, version_no: version.version_no } });
    return { version };
  });
  ok(res, out);
}));

r.put('/:code/versions/:versionNo', superAdmin, h(async (req, res) => {
  const version = await updateVersion(clean(req.params.code, 64), Number(req.params.versionNo), req.body || {}, req.account.id, req.get('if-match'));
  await audit(req, { action: 'review_type.version_update', objectType: 'review_type_version', objectId: version.id, objectLabel: `${req.params.code} v${version.version_no}`, detail: { config_hash: version.config_hash } });
  ok(res, { version });
}));

r.post('/:code/versions/:versionNo/validate', superAdmin, h(async (req, res) => {
  const out = await validateVersion(clean(req.params.code, 64), Number(req.params.versionNo), req.body || {});
  ok(res, { validation: out });
}));

r.post('/:code/versions/:versionNo/publish', superAdmin, h(async (req, res) => {
  const result = await idempotent(req, async () => {
    const published = await publishVersion(clean(req.params.code, 64), Number(req.params.versionNo), req.body || {}, req.account.id, req.get('if-match'));
    await audit(req, { action: 'review_type.publish', objectType: 'review_type_version', objectId: published.id, objectLabel: `${req.params.code} v${published.version_no}`, detail: { config_hash: published.config_hash, validation: published.validation } });
    return { version: published, validation: published.validation };
  });
  ok(res, result);
}));

export default r;
