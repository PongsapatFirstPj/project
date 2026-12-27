const express = require('express');
const edClient = require('../services/edClient');

const router = express.Router();

// Same-origin copy of an e-ed profile photo, so the progress card can be drawn
// without tainting the canvas. e-ed serves these photos publicly; only the id
// is taken from the caller.
router.get('/proxy-avatar/:id', async (req, res) => {
  const { id } = req.params;
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) return res.status(400).json({ error: 'รหัสผู้ใช้ไม่ถูกต้อง' });
  const image = await edClient.getAvatar(id);
  if (!image) return res.status(404).json({ error: 'ไม่พบรูปโปรไฟล์' });
  res.setHeader('Content-Type', image.type);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.status(200).end(image.body);
});

module.exports = router;
