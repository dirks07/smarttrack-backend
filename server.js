import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import nodemailer from 'nodemailer';
import dns from 'node:dns';
import { createClient } from '@supabase/supabase-js';

// Prioritize IPv4 DNS to eliminate Node.js/Render IPv6 timeout stalls
dns.setDefaultResultOrder('ipv4first');
dotenv.config();

const app = express();
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Origin', 'X-Requested-With', 'Content-Type', 'Accept', 'Authorization']
}));
app.use(express.json());

const supabase = createClient(
  process.env.SUPABASE_URL || '',
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || ''
);

// ==========================================
// IN-MEMORY RAM CACHE (30-Second TTL)
// ==========================================
const CACHE_TTL_MS = 30 * 1000;
const cache = {
  catalog: { data: null, expiresAt: 0 },
  requisitions: { data: null, expiresAt: 0 }
};

function getCache(key) {
  const entry = cache[key];
  if (entry && entry.data && Date.now() < entry.expiresAt) {
    return entry.data;
  }
  return null;
}

function setCache(key, data) {
  cache[key] = { data, expiresAt: Date.now() + CACHE_TTL_MS };
}

function invalidateCache(key) {
  if (key) {
    cache[key] = { data: null, expiresAt: 0 };
  } else {
    cache.catalog = { data: null, expiresAt: 0 };
    cache.requisitions = { data: null, expiresAt: 0 };
  }
}

// ==========================================
// EMAIL DISPATCH (Nodemailer Gmail SMTP + Brevo Fallback)
// ==========================================
async function dispatchSystemEmail({ to, recipientName, subject, html }) {
  const smtpUser = process.env.SMTP_USER || process.env.GMAIL_USER || process.env.EMAIL_USER;
  const smtpPass = process.env.SMTP_PASS || process.env.GMAIL_PASS || process.env.EMAIL_PASS;

  // 1. Try Resend HTTPS API (port 443 - never blocked by Render)
  if (process.env.RESEND_API_KEY) {
    const senderEmail = process.env.RESEND_FROM || process.env.SENDER_EMAIL || 'onboarding@resend.dev';
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.RESEND_API_KEY.trim()}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: `CDM SmartTrack <${senderEmail.trim()}>`,
        to: [to.trim()],
        subject,
        html
      })
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Resend error: ${errText}`);
    }
    return true;
  }

  // 2. Try Brevo HTTPS API (port 443 - never blocked by Render)
  if (process.env.BREVO_API_KEY) {
    const senderEmail = process.env.SENDER_EMAIL || smtpUser || 'dirkshaned@gmail.com';
    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'accept': 'application/json',
        'api-key': process.env.BREVO_API_KEY.trim(),
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        sender: { name: 'CDM SmartTrack', email: senderEmail.trim() },
        to: [{ email: to.trim(), name: (recipientName || 'Borrower').trim() }],
        subject,
        htmlContent: html
      })
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Brevo error: ${errText}`);
    }
    return true;
  }

  // 3. Fallback: Gmail SMTP (port 465 SSL then 587) - note: Render free tier blocks outbound SMTP ports
  if (smtpUser && smtpPass) {
    const cleanUser = smtpUser.trim();
    const cleanPass = smtpPass.replace(/\s+/g, '').trim();
    const host = process.env.SMTP_HOST || 'smtp.gmail.com';
    let lastError = null;

    for (const port of [465, 587]) {
      try {
        const transporter = nodemailer.createTransport({
          host,
          port,
          secure: port === 465,
          requireTLS: port === 587,
          auth: { user: cleanUser, pass: cleanPass },
          tls: { rejectUnauthorized: false },
          connectionTimeout: 6000,
          greetingTimeout: 6000,
          socketTimeout: 8000
        });

        await transporter.sendMail({
          from: `"CDM SmartTrack" <${cleanUser}>`,
          to: to.trim(),
          subject,
          html
        });
        return true;
      } catch (err) {
        lastError = err;
        console.warn(`SMTP attempt on port ${port} failed:`, err.message);
      }
    }
    throw new Error(`SMTP_BLOCKED: ${lastError ? lastError.message : 'Connection timeout'}`);
  }

  throw new Error('NO_EMAIL_PROVIDER: No HTTPS email API key configured.');
}

async function sendActivationEmail(recipientEmail, recipientName, token, role) {
  const backendUrl = process.env.RENDER_BASE_URL || 'https://smarttrack-backend-9g8b.onrender.com';
  const activationUrl = `${backendUrl}/api/auth/activate?token=${token}&role=${role}`;
  const htmlContent = `
    <div style="background:#090d16;color:#ffffff;padding:32px;font-family:sans-serif;border-radius:12px;max-width:480px;margin:auto;">
      <h2 style="color:#10b981;margin-bottom:8px;">CDM SMARTTRACK</h2>
      <p style="color:#94a3b8;font-size:14px;margin-bottom:20px;">Equipment & Asset Management System</p>
      <p style="font-size:15px;color:#f1f5f9;">Hello <strong>${recipientName}</strong>,</p>
      <p style="color:#94a3b8;font-size:14px;line-height:1.5;">Click below to verify your email and activate your account:</p>
      <div style="margin:24px 0;">
        <a href="${activationUrl}" style="background:#10b981;color:#022c22;padding:12px 24px;border-radius:6px;font-weight:bold;text-decoration:none;display:inline-block;">Activate Account</a>
      </div>
      <p style="color:#64748b;font-size:12px;">Link: ${activationUrl}</p>
    </div>
  `;

  await dispatchSystemEmail({
    to: recipientEmail,
    recipientName,
    subject: 'Activate Your CDM SmartTrack Account',
    html: htmlContent
  });
}

async function sendAccountPasswordEmail(recipientEmail, recipientName, accountPassword, staffId) {
  const htmlContent = `
    <div style="background:#090d16;color:#ffffff;padding:32px;font-family:sans-serif;border-radius:12px;max-width:480px;margin:auto;border:1px solid #1e293b;">
      <h2 style="color:#10b981;margin-bottom:6px;">CDM SMARTTRACK</h2>
      <p style="color:#94a3b8;font-size:13px;margin-bottom:20px;">Account Password Recovery</p>
      <p style="font-size:15px;color:#f1f5f9;">Hello <strong>${recipientName || 'Borrower'}</strong>,</p>
      <p style="color:#94a3b8;font-size:14px;line-height:1.5;">Here are your CDM SmartTrack mobile app sign-in details:</p>
      <div style="margin:20px 0;background:#0f172a;border:1px solid #10b981;border-radius:10px;padding:18px;">
        ${staffId ? `<p style="margin:0 0 8px 0;color:#94a3b8;font-size:12px;">Borrower ID: <strong style="color:#f1f5f9;font-family:monospace;">${staffId}</strong></p>` : ''}
        <p style="margin:0 0 6px 0;color:#94a3b8;font-size:12px;">Gmail: <strong style="color:#f1f5f9;">${recipientEmail}</strong></p>
        <p style="margin:10px 0 4px 0;color:#94a3b8;font-size:12px;">Password:</p>
        <div style="font-size:24px;font-weight:bold;letter-spacing:2px;color:#10b981;font-family:monospace;">${accountPassword}</div>
      </div>
      <p style="color:#64748b;font-size:12px;">You can now use this password to sign in to the SmartTrack mobile app.</p>
    </div>
  `;

  await dispatchSystemEmail({
    to: recipientEmail,
    recipientName,
    subject: 'Your CDM SmartTrack Account Password',
    html: htmlContent
  });
}

// ==========================================
// HEALTH & KEEP-ALIVE ENDPOINTS
// ==========================================
app.get('/', (req, res) => {
  res.send('SmartTrack API is live and operational.');
});

app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    uptime: Math.round(process.uptime()),
    timestamp: new Date().toISOString()
  });
});

// ==========================================
// AUTHENTICATION & ACTIVATION
// ==========================================
app.post('/api/auth/register', async (req, res) => {
  try {
    const {
      fullName,
      full_name,
      staffId,
      staff_id,
      email,
      password,
      department,
      role = 'borrower'
    } = req.body;

    const resolvedName = (fullName || full_name || '').trim();
    const resolvedStaffId = (staffId || staff_id || '').trim();
    const cleanEmail = (email || '').trim().toLowerCase();
    const cleanPassword = (password || '').trim();
    const resolvedDept = department || (role === 'admin' ? 'Property Custodian' : 'Student');

    if (!cleanEmail || !cleanPassword || !resolvedName) {
      return res.status(400).json({ error: 'Name, email, and password are required' });
    }

    if (role === 'admin') {
      const { data: existing } = await supabase
        .from('profiles')
        .select('id, email, staff_id, is_verified')
        .or(`email.ilike.${cleanEmail}${resolvedStaffId ? `,staff_id.eq.${resolvedStaffId}` : ''}`)
        .maybeSingle();

      if (existing && existing.is_verified) {
        return res.status(400).json({ error: 'An admin with this email or Staff ID already exists.' });
      }

      if (existing && !existing.is_verified) {
        await supabase
          .from('profiles')
          .update({
            full_name: resolvedName,
            staff_id: resolvedStaffId || existing.staff_id || null,
            password_hash: cleanPassword,
            department: resolvedDept
          })
          .eq('id', existing.id);

        const token = jwt.sign(
          { id: existing.id, role: 'admin' },
          process.env.JWT_SECRET || 'smarttrack-secret-key',
          { expiresIn: '1d' }
        );

        await sendActivationEmail(cleanEmail, resolvedName, token, 'admin');
        return res.status(200).json({
          message: 'Activation email re-sent! Please check your Gmail inbox and Spam folder.'
        });
      }

      const { data, error } = await supabase
        .from('profiles')
        .insert([{
          full_name: resolvedName,
          staff_id: resolvedStaffId || null,
          email: cleanEmail,
          password_hash: cleanPassword,
          department: resolvedDept,
          role: 'admin',
          is_verified: false
        }])
        .select()
        .single();

      if (error) throw error;

      const token = jwt.sign(
        { id: data.id, role: 'admin' },
        process.env.JWT_SECRET || 'smarttrack-secret-key',
        { expiresIn: '1d' }
      );

      await sendActivationEmail(cleanEmail, resolvedName, token, 'admin');

      return res.status(201).json({
        message: 'Registration successful! An activation link has been sent to your email.'
      });
    } else {
      const { data: existing } = await supabase
        .from('borrowers')
        .select('id, email, staff_id, is_verified')
        .or(`email.ilike.${cleanEmail}${resolvedStaffId ? `,staff_id.eq.${resolvedStaffId}` : ''}`)
        .maybeSingle();

      if (existing && existing.is_verified) {
        return res.status(400).json({ error: 'A borrower with this email or ID is already registered.' });
      }

      if (existing && !existing.is_verified) {
        const updatePayload = {
          full_name: resolvedName,
          password: cleanPassword,
          department: resolvedDept
        };
        if (resolvedStaffId) updatePayload.staff_id = resolvedStaffId;

        await supabase
          .from('borrowers')
          .update(updatePayload)
          .eq('id', existing.id);

        const token = jwt.sign(
          { id: existing.id, role: 'borrower' },
          process.env.JWT_SECRET || 'smarttrack-secret-key',
          { expiresIn: '1d' }
        );

        await sendActivationEmail(cleanEmail, resolvedName, token, 'borrower');
        return res.status(200).json({
          message: 'Activation email re-sent! Please check your Gmail inbox and Spam folder.'
        });
      }

      const insertPayload = {
        full_name: resolvedName,
        email: cleanEmail,
        password: cleanPassword,
        department: resolvedDept,
        is_verified: false
      };
      if (resolvedStaffId) insertPayload.staff_id = resolvedStaffId;

      const { data, error } = await supabase
        .from('borrowers')
        .insert([insertPayload])
        .select()
        .single();

      if (error) throw error;

      const token = jwt.sign(
        { id: data.id, role: 'borrower' },
        process.env.JWT_SECRET || 'smarttrack-secret-key',
        { expiresIn: '1d' }
      );

      await sendActivationEmail(cleanEmail, resolvedName, token, 'borrower');

      return res.status(201).json({
        message: 'Registration successful! An activation link has been sent to your email.'
      });
    }
  } catch (err) {
    console.error('Registration handler error:', err);
    return res.status(500).json({ error: err.message || 'Internal server error' });
  }
});

app.get('/api/auth/activate', async (req, res) => {
  try {
    const { token, role } = req.query;
    if (!token) return res.status(400).send('Invalid or missing activation token.');

    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'smarttrack-secret-key');
    const table = role === 'admin' ? 'profiles' : 'borrowers';

    const { error } = await supabase
      .from(table)
      .update({ is_verified: true })
      .filter('id', 'eq', decoded.id);

    if (error) throw error;

    res.send(`
      <div style="background:#090d16;color:#ffffff;padding:40px;text-align:center;font-family:sans-serif;height:100vh;">
        <h1 style="color:#10b981;">Account Activated!</h1>
        <p style="color:#cbd5e1;font-size:16px;">Your account has been successfully verified. You can now return to the app or admin workstation and sign in.</p>
      </div>
    `);
  } catch (err) {
    res.status(400).send(`
      <div style="background:#090d16;color:#ffffff;padding:40px;text-align:center;font-family:sans-serif;height:100vh;">
        <h1 style="color:#ef4444;">Activation Failed</h1>
        <p style="color:#cbd5e1;">The activation link is invalid or has expired.</p>
      </div>
    `);
  }
});

// Parallel Login Lookup (profiles + borrowers simultaneously)
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, identifier, staff_id, staffId, password } = req.body;
    const loginIdent = (email || identifier || staff_id || staffId || '').trim().toLowerCase();
    const cleanPassword = (password || '').trim();

    if (!loginIdent || !cleanPassword) {
      return res.status(400).json({ error: 'Email/ID and password are required' });
    }

    const [adminRes, borrowerRes] = await Promise.all([
      supabase
        .from('profiles')
        .select('*')
        .or(`email.ilike.${loginIdent},staff_id.ilike.${loginIdent}`)
        .maybeSingle(),
      supabase
        .from('borrowers')
        .select('*')
        .or(`email.ilike.${loginIdent},staff_id.ilike.${loginIdent}`)
        .maybeSingle()
    ]);

    const adminUser = adminRes.data;
    if (adminUser) {
      const storedHash = adminUser.password_hash || '';
      let isValid = cleanPassword === storedHash;
      if (!isValid && storedHash.startsWith('$2')) {
        isValid = await bcrypt.compare(cleanPassword, storedHash);
      }
      if (isValid) {
        if (!adminUser.is_verified) {
          return res.status(403).json({
            error: 'Account not verified. Please check your email to activate your account.'
          });
        }
        const token = jwt.sign(
          { id: adminUser.id, role: adminUser.role || 'admin', email: adminUser.email },
          process.env.JWT_SECRET || 'smarttrack-secret-key',
          { expiresIn: '7d' }
        );
        return res.json({
          message: 'Admin login successful',
          token,
          user: adminUser,
          profile: adminUser
        });
      }
    }

    const borrowerUser = borrowerRes.data;
    if (borrowerUser) {
      const storedPass = borrowerUser.password || '';
      let isValid = cleanPassword === storedPass;
      if (!isValid && storedPass.startsWith('$2')) {
        isValid = await bcrypt.compare(cleanPassword, storedPass);
      }
      if (isValid) {
        if (!borrowerUser.is_verified) {
          return res.status(403).json({
            error: 'Account not verified. Please check your email to activate your account.'
          });
        }
        const token = jwt.sign(
          { id: borrowerUser.id, role: 'borrower', email: borrowerUser.email },
          process.env.JWT_SECRET || 'smarttrack-secret-key',
          { expiresIn: '7d' }
        );
        return res.json({
          message: 'Borrower login successful',
          token,
          user: borrowerUser,
          profile: borrowerUser
        });
      }
    }

    return res.status(401).json({ error: 'Invalid credentials. Please verify your email/ID and password.' });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: err.message || 'Internal server error' });
  }
});


// ==========================================
// FORGOT PASSWORD (DIRECT GMAIL PASSWORD DELIVERY)
// ==========================================
app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const identifier = String(req.body.email || req.body.identifier || req.body.staffId || '').trim().toLowerCase();
    const requestedRole = String(req.body.role || '').trim().toLowerCase();

    if (!identifier) {
      return res.status(400).json({ error: 'Please enter your registered Gmail address or Staff/Borrower ID.' });
    }

    if (requestedRole === 'admin') {
      const { data: adminUser, error: adminErr } = await supabase
        .from('profiles')
        .select('id, full_name, email, staff_id, password_hash, is_verified')
        .or(`email.ilike.${identifier},staff_id.ilike.${identifier}`)
        .maybeSingle();

      if (adminErr) throw adminErr;

      if (!adminUser || !adminUser.email) {
        return res.status(404).json({ error: 'No admin account found with that Gmail or Staff ID.' });
      }

      let passwordToSend = String(adminUser.password_hash || '').trim();
      if (!passwordToSend || passwordToSend.startsWith('$2')) {
        passwordToSend = `ADM-${Math.floor(100000 + Math.random() * 900000)}`;
        const { error: updErr } = await supabase
          .from('profiles')
          .update({ password_hash: passwordToSend, is_verified: true })
          .eq('id', adminUser.id);
        if (updErr) throw updErr;
      } else if (!adminUser.is_verified) {
        await supabase
          .from('profiles')
          .update({ is_verified: true })
          .eq('id', adminUser.id);
      }

      const [localPart, domainPart] = adminUser.email.split('@');
      const maskedEmail = localPart.length > 2
        ? `${localPart.slice(0, 2)}${'*'.repeat(Math.min(5, localPart.length - 2))}@${domainPart}`
        : adminUser.email;

      try {
        await sendAccountPasswordEmail(adminUser.email, adminUser.full_name, passwordToSend, adminUser.staff_id);
        return res.json({
          sentViaEmail: true,
          message: `Admin password has been sent to ${maskedEmail}. Please check your Gmail inbox (and Spam folder).`,
          maskedEmail
        });
      } catch (emailErr) {
        console.warn('Admin email dispatch failed on Render:', emailErr.message);
        return res.status(503).json({
          error: `Could not send email from Render (${emailErr.message}). Please verify BREVO_API_KEY and SENDER_EMAIL in Render.`
        });
      }
    }

    const { data: borrower, error } = await supabase
      .from('borrowers')
      .select('id, full_name, email, staff_id, password, is_verified')
      .or(`email.ilike.${identifier},staff_id.ilike.${identifier}`)
      .maybeSingle();

    if (error) throw error;

    if (!borrower || !borrower.email) {
      return res.status(404).json({ error: 'No borrower account found with that Gmail or Student/Staff ID.' });
    }

    let passwordToSend = String(borrower.password || '').trim();
    if (!passwordToSend || passwordToSend.startsWith('$2')) {
      passwordToSend = `CDM-${Math.floor(100000 + Math.random() * 900000)}`;
      const { error: updErr } = await supabase
        .from('borrowers')
        .update({ password: passwordToSend, is_verified: true })
        .eq('id', borrower.id);
      if (updErr) throw updErr;
    } else if (!borrower.is_verified) {
      await supabase
        .from('borrowers')
        .update({ is_verified: true })
        .eq('id', borrower.id);
    }

    const [localPart, domainPart] = borrower.email.split('@');
    const maskedEmail = localPart.length > 2
      ? `${localPart.slice(0, 2)}${'*'.repeat(Math.min(5, localPart.length - 2))}@${domainPart}`
      : borrower.email;

    try {
      await sendAccountPasswordEmail(borrower.email, borrower.full_name, passwordToSend, borrower.staff_id);
      return res.json({
        sentViaEmail: true,
        message: `Your password has been sent to ${maskedEmail}. Please check your Gmail inbox (and Spam folder).`,
        maskedEmail
      });
    } catch (emailErr) {
      console.warn('Email dispatch failed on Render:', emailErr.message);
      return res.status(503).json({
        error: `Could not send email from Render (${emailErr.message}). Please set BREVO_API_KEY or RESEND_API_KEY in Render Environment Variables so Gmail delivery works over HTTPS.`
      });
    }
  } catch (err) {
    console.error('Forgot password error:', err);
    return res.status(500).json({ error: err.message || 'Failed to send password to Gmail.' });
  }
});

// ==========================================
// CATALOG & RESTOCK (items table)
// ==========================================
app.get('/api/catalog', async (req, res) => {
  try {
    const cached = getCache('catalog');
    if (cached && req.query.fresh !== '1') {
      return res.json(cached);
    }

    const { data, error } = await supabase
      .from('items')
      .select('*')
      .order('name');

    if (error) throw error;
    const rows = data ?? [];
    if (!Array.isArray(rows)) throw new Error('Catalog query did not return an array.');

    const normalized = rows.map(item => {
      const rawCategory = String(item.category || item.item_category || 'Equipment').trim();
      const rawDestination = String(item.destination || '').trim().toLowerCase();
      const isUnserviceable = /\[UNSERVICEABLE\]/i.test(rawCategory) || String(item.serviceability || '').toLowerCase() === 'unserviceable';
      let cleanCategory = rawCategory.replace(/\[RECORDS_ONLY\]/ig, '').replace(/\[UNSERVICEABLE\]/ig, '').trim();
      let cleanLocation = item.location || null;
      let recordsOnly = Boolean(item.records_only) ||
        /\[RECORDS_ONLY\]/i.test(rawCategory) ||
        rawDestination === 'other';

      if (cleanCategory.includes(' ||| ')) {
        const parts = cleanCategory.split(' ||| ');
        cleanCategory = parts[0].trim();
        if (!cleanLocation) cleanLocation = parts[1].trim();
      } else if (cleanCategory.includes(' - Loc: ')) {
        const parts = cleanCategory.split(' - Loc: ');
        cleanCategory = parts[0].trim();
        if (!cleanLocation) cleanLocation = parts[1].trim();
      }

      const categoryKey = cleanCategory.toLowerCase();
      if (['consumable', 'consumables', 'peripheral', 'peripherals'].includes(categoryKey)) {
        cleanCategory = 'Consumable';
      } else if (['equipment', 'equipments'].includes(categoryKey)) {
        cleanCategory = 'Equipment';
      } else if (categoryKey === 'other') {
        cleanCategory = 'Other';
        recordsOnly = true;
      }

      return {
        ...item,
        category: cleanCategory || 'Equipment',
        item_category: cleanCategory || 'Equipment',
        destination: recordsOnly ? 'Other' : 'Catalog',
        records_only: recordsOnly,
        serviceability: isUnserviceable ? 'Unserviceable' : 'Serviceable',
        location: cleanLocation,
        title: item.name,
        equipmentName: item.name,
        available: item.available_quantity ?? item.availability ?? 0,
        available_quantity: item.available_quantity ?? item.availability ?? 0,
        total: item.total_quantity
      };
    });

    setCache('catalog', normalized);
    res.json(normalized);
  } catch (err) {
    console.error('Catalog fetch error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/catalog', async (req, res) => {
  try {
    const { sku, name, category, quantity } = req.body;
    const qty = parseInt(quantity, 10) || 1;
    const cleanSku = (sku || '').trim();

    const { data: existing } = await supabase
      .from('items')
      .select('*')
      .eq('sku', cleanSku)
      .maybeSingle();

    if (existing) {
      const currentAvail = Number(existing.available_quantity ?? existing.availability ?? 0);
      const nextTotal = Number(existing.total_quantity || 0) + qty;
      const nextAvail = currentAvail + qty;
      const updatePayload = {
        total_quantity: nextTotal,
        available_quantity: nextAvail,
        updated_at: new Date().toISOString()
      };

      let updateResult = await supabase
        .from('items')
        .update(updatePayload)
        .filter('id', 'eq', existing.id)
        .select()
        .single();

      if (updateResult.error && /available_quantity/i.test(updateResult.error.message || '')) {
        const legacyPayload = { ...updatePayload, availability: nextAvail };
        delete legacyPayload.available_quantity;
        updateResult = await supabase
          .from('items')
          .update(legacyPayload)
          .filter('id', 'eq', existing.id)
          .select()
          .single();
      }

      if (updateResult.error) throw updateResult.error;
      invalidateCache('catalog');
      return res.json({
        ...updateResult.data,
        available_quantity: Number(updateResult.data.available_quantity ?? updateResult.data.availability ?? nextAvail)
      });
    } else {
      const insertPayload = {
        sku: cleanSku,
        name: (name || '').trim(),
        category: category || 'Equipment',
        total_quantity: qty,
        available_quantity: qty
      };

      let insertResult = await supabase
        .from('items')
        .insert([insertPayload])
        .select()
        .single();

      if (insertResult.error && /available_quantity/i.test(insertResult.error.message || '')) {
        const legacyPayload = { ...insertPayload, availability: qty };
        delete legacyPayload.available_quantity;
        insertResult = await supabase
          .from('items')
          .insert([legacyPayload])
          .select()
          .single();
      }

      if (insertResult.error) throw insertResult.error;
      invalidateCache('catalog');
      return res.status(201).json({
        ...insertResult.data,
        available_quantity: Number(insertResult.data.available_quantity ?? insertResult.data.availability ?? qty)
      });
    }
  } catch (err) {
    console.error('Restock API error:', err);
    res.status(500).json({ error: err.message });
  }
});

async function handleUpdateCatalogItemRoute(req, res) {
  try {
    const rawId = decodeURIComponent(req.params.id || '').trim();
    const { sku, name, category, location, total_quantity, available_quantity } = req.body || {};

    let existing = null;
    if (rawId) {
      const byId = await supabase.from('items').select('*').eq('id', rawId).maybeSingle();
      if (byId.data) existing = byId.data;
      if (!existing) {
        const bySku = await supabase.from('items').select('*').eq('sku', rawId).maybeSingle();
        if (bySku.data) existing = bySku.data;
      }
    }
    if (!existing && sku) {
      const byBodySku = await supabase.from('items').select('*').eq('sku', String(sku).trim()).maybeSingle();
      if (byBodySku.data) existing = byBodySku.data;
    }

    if (!existing) {
      return res.status(404).json({ error: 'Catalog item not found.' });
    }

    const parsedTotal =
      total_quantity !== undefined && total_quantity !== null && total_quantity !== ''
        ? parseInt(total_quantity, 10)
        : Number(existing.total_quantity ?? 0);

    const parsedAvail =
      available_quantity !== undefined && available_quantity !== null && available_quantity !== ''
        ? parseInt(available_quantity, 10)
        : Number(existing.available_quantity ?? existing.availability ?? 0);

    if (Number.isNaN(parsedTotal) || Number.isNaN(parsedAvail) || parsedTotal < 0 || parsedAvail < 0) {
      return res.status(400).json({ error: 'Total and available quantities must be valid non-negative integers.' });
    }

    if (parsedAvail > parsedTotal) {
      return res.status(400).json({
        error: `Available quantity (${parsedAvail}) cannot exceed total quantity (${parsedTotal}).`
      });
    }

    const updatePayload = {
      sku: sku !== undefined && String(sku).trim() !== '' ? String(sku).trim() : existing.sku,
      name: name !== undefined && String(name).trim() !== '' ? String(name).trim() : existing.name,
      category: category !== undefined ? String(category).trim() : existing.category,
      total_quantity: parsedTotal,
      available_quantity: parsedAvail,
      updated_at: new Date().toISOString()
    };

    if (location !== undefined) {
      updatePayload.location = location ? String(location).trim() : null;
    }

    let updateRes = await supabase
      .from('items')
      .update(updatePayload)
      .filter('id', 'eq', existing.id)
      .select()
      .single();

    if (updateRes.error) {
      const fallbackPayload = {
        sku: updatePayload.sku,
        name: updatePayload.name,
        category: updatePayload.category,
        total_quantity: parsedTotal
      };
      if (/available_quantity/i.test(updateRes.error.message || '')) {
        fallbackPayload.availability = parsedAvail;
      } else {
        fallbackPayload.available_quantity = parsedAvail;
      }
      updateRes = await supabase
        .from('items')
        .update(fallbackPayload)
        .filter('id', 'eq', existing.id)
        .select()
        .single();
    }

    if (updateRes.error) throw updateRes.error;

    invalidateCache('catalog');
    return res.json({
      ...updateRes.data,
      total_quantity: Number(updateRes.data.total_quantity ?? parsedTotal),
      available_quantity: Number(updateRes.data.available_quantity ?? updateRes.data.availability ?? parsedAvail)
    });
  } catch (err) {
    console.error('Update catalog item error:', err);
    return res.status(500).json({ error: err.message || 'Failed to update catalog item.' });
  }
}

app.put('/api/catalog/:id', handleUpdateCatalogItemRoute);
app.patch('/api/catalog/:id', handleUpdateCatalogItemRoute);

app.delete('/api/catalog/:id', async (req, res) => {
  try {
    const rawId = decodeURIComponent(req.params.id || '').trim();
    let existing = null;
    const byId = await supabase.from('items').select('id').eq('id', rawId).maybeSingle();
    if (byId.data) {
      existing = byId.data;
    } else {
      const bySku = await supabase.from('items').select('id').eq('sku', rawId).maybeSingle();
      if (bySku.data) existing = bySku.data;
    }

    if (!existing) {
      return res.status(404).json({ error: 'Catalog item not found.' });
    }

    const { error } = await supabase
      .from('items')
      .delete()
      .filter('id', 'eq', existing.id);

    if (error) throw error;

    invalidateCache('catalog');
    return res.json({ message: 'Catalog item deleted successfully.' });
  } catch (err) {
    console.error('Delete catalog item error:', err);
    return res.status(500).json({ error: err.message || 'Failed to delete catalog item.' });
  }
});


// ==========================================
// REQUISITION ROUTES
// ==========================================
app.post('/api/requisitions', async (req, res) => {
  try {
    const { borrower_id, borrower_name, item_id, equipment_id, item_name, quantity, purpose } = req.body;

    const bName = (borrower_name && borrower_name.trim()) ? borrower_name.trim() : 'Student Borrower';
    const bId = (borrower_id && borrower_id.trim()) ? borrower_id.trim() : 'STU-001';
    const resolvedItem = item_name || 'Equipment Item';
    const resolvedItemId = String(item_id || equipment_id || '');
    const ticketNo = 'ST-' + Math.floor(100000 + Math.random() * 900000);

    const insertPayload = {
      ticket_no: ticketNo,
      borrower_id: bId,
      borrower_name: bName,
      item_name: resolvedItem,
      quantity: parseInt(quantity, 10) || 1,
      purpose: purpose || 'Academic Project',
      status: 'pending',
      requested_at: new Date().toISOString()
    };

    if (resolvedItemId) {
      insertPayload.item_id = resolvedItemId;
      insertPayload.equipment_id = resolvedItemId;
    }

    const { data, error } = await supabase
      .from('requisitions')
      .insert([insertPayload])
      .select()
      .single();

    if (error) {
      console.error('Supabase Requisition Insert Error:', error);
      return res.status(500).json({ error: error.message });
    }

    invalidateCache('requisitions');
    res.status(201).json(data);
  } catch (err) {
    console.error('Requisition creation error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/requisitions', async (req, res) => {
  try {
    const cached = getCache('requisitions');
    if (cached && req.query.fresh !== '1') {
      return res.json(cached);
    }

    const { data, error } = await supabase
      .from('requisitions')
      .select('*')
      .order('requested_at', { ascending: false });

    if (error) throw error;
    const rows = data || [];
    setCache('requisitions', rows);
    res.json(rows);
  } catch (err) {
    console.error('Fetch requisitions error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/requisitions/borrower/:identifier', async (req, res) => {
  try {
    const rawId = decodeURIComponent(req.params.identifier).trim();

    const { data, error } = await supabase
      .from('requisitions')
      .select('*')
      .or(`borrower_name.ilike.%${rawId}%,borrower_id.eq.${rawId}`)
      .order('requested_at', { ascending: false });

    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    console.error('Fetch borrower tickets error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/requisitions/:id/status', async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    const updatePayload = { status };
    if (status === 'claimed') {
      updatePayload.dispatched_at = new Date().toISOString();
    } else if (status === 'returned') {
      updatePayload.returned_at = new Date().toISOString();
    }

    const { data, error } = await supabase
      .from('requisitions')
      .update(updatePayload)
      .filter('id', 'eq', id)
      .select()
      .single();

    if (error) {
      console.error('Requisition status update error:', error);
      return res.status(500).json({ error: error.message });
    }

    try {
      if (data && data.item_name) {
        const { data: itemData } = await supabase
          .from('items')
          .select('*')
          .ilike('name', data.item_name.trim())
          .maybeSingle();

        if (itemData) {
          const qtyDelta = parseInt(data.quantity, 10) || 1;
          const currentAvail = Number(itemData.available_quantity ?? itemData.availability ?? 0);
          let newQty = currentAvail;

          if (status === 'claimed') {
            newQty = Math.max(0, currentAvail - qtyDelta);
          } else if (status === 'returned') {
            newQty = Math.min(
              Number(itemData.total_quantity || 0),
              currentAvail + qtyDelta
            );
          }

          const { error: stockErr } = await supabase
            .from('items')
            .update({ available_quantity: newQty })
            .filter('id', 'eq', itemData.id);

          if (stockErr && stockErr.message && stockErr.message.includes('available_quantity')) {
            await supabase
              .from('items')
              .update({ availability: newQty })
              .filter('id', 'eq', itemData.id);
          }
        }
      }
    } catch (stockErr) {
      console.warn('Inventory quantity adjust warning (non-fatal):', stockErr.message);
    }

    invalidateCache();
    return invalidateCache('requisitions');
    invalidateCache('items');
    res.json(data);
  } catch (err) {
    console.error('Status update error:', err);
    res.status(500).json({ error: err.message || 'Internal server error' });
  }
});

app.delete('/api/requisitions/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { data, error } = await supabase
      .from('requisitions')
      .delete()
      .filter('id', 'eq', id)
      .select();

    if (error) {
      console.error('Delete requisition error:', error);
      return res.status(500).json({ error: error.message });
    }

    invalidateCache('requisitions');
    return res.json({ message: 'Ticket deleted successfully', data });
  } catch (err) {
    console.error('Fatal delete error:', err);
    return res.status(500).json({ error: err.message || 'Internal server error' });
  }
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`SmartTrack Server active on port ${PORT}`));
