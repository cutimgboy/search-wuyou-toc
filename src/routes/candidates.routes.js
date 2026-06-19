const express = require('express');
const fs = require('node:fs/promises');
const { resolveHrScope, isSystemAdmin, isAdminRole } = require('../middleware/auth');
const { buildCandidateExportWorkbook } = require('../services/excel-candidate-export');
const { buildZipArchive } = require('../services/zip-builder');
const { resolveExistingResumePreviewPath, buildAttachmentDisposition } = require('./_shared/resume-files');
const {
  buildResumeBundleEntryName,
  buildCandidateExportFileName,
  buildResumeBundleArchiveName
} = require('./_shared/file-naming');

// 仅候选人组内部使用的入参规整 helper:去重 + 仅保留正整数。
function normalizeCandidateIds(value) {
  return [...new Set(
    (Array.isArray(value) ? value : [])
      .map((item) => Number(item))
      .filter((item) => Number.isInteger(item) && item > 0)
  )];
}

module.exports = function createCandidatesRouter({ services, pool }) {
  const router = express.Router();

  router.get('/', async (req, res, next) => {
    try {
      const admin = req.user && isAdminRole(req.user);
      const scope = resolveHrScope(req) || {};
      const result = await services.candidates.listCandidates({
        jobKey: req.query.jobKey,
        status: req.query.status,
        resumeState: req.query.resumeState,
        phoneState: req.query.phoneState,
        wechatState: req.query.wechatState,
        keyword: req.query.keyword,
        dateField: req.query.dateField,
        dateFrom: req.query.dateFrom,
        dateTo: req.query.dateTo,
        page: req.query.page ? Number(req.query.page) : undefined,
        pageSize: req.query.pageSize ? Number(req.query.pageSize) : undefined,
        hrAccountId: scope.hrAccountId,
        departmentId: scope.departmentId,
        includeHrName: admin
      });

      if (Array.isArray(result)) {
        res.json({
          items: result,
          pagination: {
            page: 1,
            pageSize: result.length,
            total: result.length,
            totalPages: result.length ? 1 : 0
          }
        });
        return;
      }

      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/ids', async (req, res, next) => {
    try {
      const scope = resolveHrScope(req) || {};
      const result = await services.candidates.listCandidateIds({
        jobKey: req.query.jobKey,
        status: req.query.status,
        resumeState: req.query.resumeState,
        phoneState: req.query.phoneState,
        wechatState: req.query.wechatState,
        keyword: req.query.keyword,
        dateField: req.query.dateField,
        dateFrom: req.query.dateFrom,
        dateTo: req.query.dateTo,
        hrAccountId: scope.hrAccountId,
        departmentId: scope.departmentId
      });
      res.json(result || { ids: [], total: 0 });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:candidateId', async (req, res, next) => {
    try {
      const item = await services.candidates.getCandidateDetail(req.params.candidateId);
      if (!item) {
        res.status(404).json({
          error: 'candidate_not_found',
          message: '未找到对应候选人。'
        });
        return;
      }

      if (req.user && !isSystemAdmin(req.user)) {
        const candidateHrId = item.hr_account_id;
        if (req.user.role === 'hr') {
          if (!candidateHrId || String(candidateHrId) !== String(req.user.hr_account_id)) {
            return res.status(403).json({ error: 'forbidden', message: '无权查看该候选人。' });
          }
        } else if (req.user.role === 'dept_admin') {
          // 与 PATCH guard-status 路径保持一致：candidate.hr_account_id 为空时
          // 通过 job 反查部门，反查失败一律拒绝。
          let resolvedDeptId = null;
          if (candidateHrId) {
            const hrDept = await pool?.query('select department_id from hr_accounts where id = $1', [candidateHrId]);
            resolvedDeptId = hrDept?.rows[0]?.department_id || null;
          }
          if (!resolvedDeptId) {
            const jobDept = await pool?.query(
              `select ha.department_id
               from job_candidates jc
               join jobs j on j.id = jc.job_id
               left join hr_accounts ha on ha.id = j.hr_account_id
               where jc.id = $1`,
              [req.params.candidateId]
            );
            resolvedDeptId = jobDept?.rows[0]?.department_id || null;
          }
          if (!resolvedDeptId || String(resolvedDeptId) !== String(req.user.department_id)) {
            return res.status(403).json({ error: 'forbidden', message: '无权查看该候选人。' });
          }
        } else {
          return res.status(403).json({ error: 'forbidden' });
        }
      }

      if (services.agent?.getFollowupDecision) {
        item.followupDecision = await services.agent.getFollowupDecision(req.params.candidateId);
      }

      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  // 更新候选人风险标记（guard_status）。普通 HR 仅能改自己负责的候选人，
  // 部门管理员仅能改本部门的候选人，系统管理员可以改任何人。
  router.patch('/:candidateId/guard-status', async (req, res, next) => {
    try {
      const validStatuses = ['active', 'manual_hold', 'do_not_contact', 'job_closed'];
      const { guardStatus } = req.body || {};
      if (!validStatuses.includes(guardStatus)) {
        return res.status(400).json({ error: 'invalid_guard_status', message: '风险标记取值不合法' });
      }
      if (!req.user) {
        return res.status(403).json({ error: 'forbidden' });
      }
      // 同时拿候选人挂载的 hr_account_id 与 job_id，用于在 hr_account_id 为空（孤儿数据）时
      // 通过 job 反查部门，避免 dept_admin 因 candidateHrId 短路访问任意孤儿候选人。
      const candidateRow = await pool?.query(
        'select hr_account_id, job_id from job_candidates where id = $1',
        [req.params.candidateId]
      );
      if (!candidateRow?.rows[0]) {
        return res.status(404).json({ error: 'candidate_not_found', message: '未找到对应候选人。' });
      }
      const candidateHrId = candidateRow.rows[0].hr_account_id;
      const candidateJobId = candidateRow.rows[0].job_id;
      if (!isSystemAdmin(req.user)) {
        if (req.user.role === 'hr') {
          if (!candidateHrId || String(candidateHrId) !== String(req.user.hr_account_id)) {
            return res.status(403).json({ error: 'forbidden', message: '无权操作该候选人。' });
          }
        } else if (req.user.role === 'dept_admin') {
          // 优先按 candidate.hr_account_id 反查部门；为空则尝试通过 job.hr_account_id 反查；
          // 任一路径都拿不到部门时，对非系统管理员一律拒绝。
          let resolvedDeptId = null;
          if (candidateHrId) {
            const hrDept = await pool?.query('select department_id from hr_accounts where id = $1', [candidateHrId]);
            resolvedDeptId = hrDept?.rows[0]?.department_id || null;
          }
          if (!resolvedDeptId && candidateJobId) {
            const jobDept = await pool?.query(
              'select ha.department_id from jobs j left join hr_accounts ha on ha.id = j.hr_account_id where j.id = $1',
              [candidateJobId]
            );
            resolvedDeptId = jobDept?.rows[0]?.department_id || null;
          }
          if (!resolvedDeptId || String(resolvedDeptId) !== String(req.user.department_id)) {
            return res.status(403).json({ error: 'forbidden', message: '无权操作该候选人。' });
          }
        } else {
          return res.status(403).json({ error: 'forbidden' });
        }
      }
      await pool?.query(
        'update job_candidates set guard_status = $2, updated_at = now() where id = $1',
        [req.params.candidateId, guardStatus]
      );
      res.json({ ok: true, guardStatus });
    } catch (error) {
      next(error);
    }
  });

  router.post('/bulk-resume-download', async (req, res, next) => {
    try {
      const candidateIds = normalizeCandidateIds(req.body?.candidateIds);

      if (!candidateIds.length) {
        res.status(400).json({
          error: 'candidate_ids_required',
          message: '请先选择需要下载简历的候选人。'
        });
        return;
      }

      if (candidateIds.length > 200) {
        res.status(400).json({
          error: 'candidate_ids_too_many',
          message: '单次最多支持批量下载 200 份简历。'
        });
        return;
      }

      const scope = resolveHrScope(req) || {};
      const bundleCandidates = await services.candidates.listResumeBundleCandidates({
        candidateIds,
        hrAccountId: scope.hrAccountId,
        departmentId: scope.departmentId
      });

      const bundleFiles = [];
      const usedEntryNames = new Set();

      for (const candidate of bundleCandidates) {
        const resumePath = await resolveExistingResumePreviewPath(candidate.resume_path);
        if (!resumePath) {
          continue;
        }

        try {
          const content = await fs.readFile(resumePath);
          bundleFiles.push({
            name: buildResumeBundleEntryName(candidate, resumePath, usedEntryNames),
            data: content,
            mtime: candidate.resume_downloaded_at || null
          });
        } catch (error) {
          if (error.code === 'ENOENT') {
            continue;
          }

          throw error;
        }
      }

      if (!bundleFiles.length) {
        res.status(400).json({
          error: 'resume_bundle_empty',
          message: '所选候选人暂无可下载简历。'
        });
        return;
      }

      const skippedCount = Math.max(candidateIds.length - bundleFiles.length, 0);
      const archive = buildZipArchive(bundleFiles);
      const fileName = buildResumeBundleArchiveName();

      res.type('application/zip');
      res.set('Content-Length', String(archive.length));
      res.set('Content-Disposition', buildAttachmentDisposition(fileName, 'candidate-resumes.zip'));
      res.set('X-Resume-Bundle-Count', String(bundleFiles.length));
      res.set('X-Resume-Bundle-Skipped', String(skippedCount));
      res.send(archive);
    } catch (error) {
      next(error);
    }
  });

  router.post('/export', async (req, res, next) => {
    try {
      const candidateIds = normalizeCandidateIds(req.body?.ids);

      if (!candidateIds.length) {
        res.status(400).json({
          error: 'candidate_ids_required',
          message: '请先选择需要导出的候选人。'
        });
        return;
      }

      if (candidateIds.length > 5000) {
        res.status(400).json({
          error: 'candidate_ids_too_many',
          message: '单次最多支持导出 5000 条候选人，请收紧筛选条件后重试。'
        });
        return;
      }

      const scope = resolveHrScope(req) || {};
      const includeHrName = Boolean(req.user && isAdminRole(req.user));

      const records = await services.candidates.listCandidatesForExport({
        candidateIds,
        hrAccountId: scope.hrAccountId,
        departmentId: scope.departmentId,
        includeHrName
      });

      const buffer = await buildCandidateExportWorkbook({
        records,
        includeHrName,
        timezone: 'Asia/Shanghai'
      });

      const fileName = buildCandidateExportFileName();

      res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.set('Content-Length', String(buffer.length));
      res.set('Content-Disposition', buildAttachmentDisposition(fileName, 'candidate-list.xlsx'));
      res.send(buffer);
    } catch (error) {
      next(error);
    }
  });

  return router;
};
