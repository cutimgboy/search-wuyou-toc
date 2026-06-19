const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const express = require('express');
const { resolveExistingResumePreviewPath } = require('./_shared/resume-files');

// /api/resume-preview:按 path 流式回传简历文件(inline 预览)。
// 目录穿越防护由 _shared/resume-files 单一来源提供。
module.exports = function createResumePreviewRouter() {
  const router = express.Router();

  router.get('/', async (req, res, next) => {
    try {
      const resumePath = await resolveExistingResumePreviewPath(req.query.path);
      if (!resumePath) {
        res.status(400).json({
          error: 'invalid_resume_path',
          message: '简历路径不合法。'
        });
        return;
      }

      await fs.access(resumePath);
      res.type(path.extname(resumePath));
      res.set('Content-Disposition', 'inline');
      createReadStream(resumePath)
        .on('error', next)
        .pipe(res);
    } catch (error) {
      if (error.code === 'ENOENT') {
        res.status(404).json({
          error: 'resume_not_found',
          message: '未找到对应简历文件。'
        });
        return;
      }

      next(error);
    }
  });

  return router;
};
