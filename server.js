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
async function dispatchEmail({ toEmail, toName, subject, htmlContent }) {
  const smtpUser = process.env.SMTP_USER || process.env.GMAIL_USER || process.env.EMAIL_USER;
  const smtpPass = process.env.SMTP_PASS || process.env.GMAIL_PASS || process.env.EMAIL_PASS;
  let lastSmtpError = null;

  if (smtpUser && smtpPass) {
    try {
      const port = Number(process.env.SMTP_PORT || 465);
      const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST || 'smtp.gmail.com',
        port,
        secure: port === 465,
        connectionTimeout: 8000,
        greetingTimeout: 8000,
        socketTimeout: 10000,
        auth: { user: smtpUser.trim(), pass: smtpPass.trim() }
      });

      await transporter.sendMail({
        from: `"CDM SmartTrack" <${smtpUser.trim()}>`,
        to: toEmail.trim(),
        subject,
        html: htmlContent
      });
      return;
    } catch (smtpErr) {
      lastSmtpError = smtpErr;
      console.warn('SMTP send failed or timed out, checking HTTP API fallback:', smtpErr.message);
    }
  }

  if (process.env.RESEND_API_KEY) {
    const senderEmail = process.env.SENDER_EMAIL || 'onboarding@resend.dev';
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.RESEND_API_KEY.trim()}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: `CDM SmartTrack <${senderEmail.trim()}>`,
        to: [toEmail.trim()],
        subject,
        html: htmlContent
      })
    });
    if (response.ok) return;
    const errText = await response.text();
    throw new Error(`Resend error: ${errText}`);
  }

  if (process.env.BREVO_API_KEY) {
    const senderEmail = process.env.SENDER_EMAIL || 'dirkshaned@gmail.com';
    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'accept': 'application/json',
        'api-key': process.env.BREVO_API_KEY.trim(),
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        sender: { name: 'CDM SmartTrack', email: senderEmail.trim() },
        to: [{ email: toEmail.trim(), name: (toName || 'Borrower').trim() }],
        subject,
        htmlContent
      })
    });
    if (response.ok) return;
    const errText = await response.text();
    throw new Error(`Brevo error: ${errText}`);
  }

  if (lastSmtpError) {
    throw new Error(`Gmail SMTP blocked/timed out on Render (${lastSmtpError.message}). Add BREVO_API_KEY or RESEND_API_KEY in Render Environment Variables.`);
  }
  throw new Error('No email provider configured on Render (set BREVO_API_KEY, RESEND_API_KEY, or SMTP_USER/SMTP_PASS).');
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
  await dispatchEmail({
    toEmail: recipientEmail,
    toName: recipientName,
    subject: 'Activate Your CDM SmartTrack Account',
    htmlContent
  });
}

async function sendPasswordRecoveryEmail(recipientEmail, recipientName, passwordOrTemp, isTemp = false) {
  const htmlContent = `
    <div style="background:#090d16;color:#ffffff;padding:32px;font-family:sans-serif;border-radius:12px;max-width:480px;margin:auto;">
      <h2 style="color:#10b981;margin-bottom:8px;">CDM SMARTTRACK</h2>
      <p style="color:#94a3b8;font-size:14px;margin-bottom:20px;">Account Password Recovery</p>
      <p style="font-size:15px;color:#f1f5f9;">Hello <strong>${recipientName || 'Borrower'}</strong>,</p>
      <p style="color:#94a3b8;font-size:14px;line-height:1.5;">
        ${isTemp ? 'Your account password has been reset to a temporary password:' : 'Here are your CDM SmartTrack sign-in credentials:'}
      </p>
      <div style="background:#0f172a;border:1px solid #1e293b;padding:14px 18px;border-radius:8px;margin:20px 0;">
        <p style="margin:0 0 6px 0;color:#94a3b8;font-size:12px;">Email: <strong style="color:#f8fafc;">${recipientEmail}</strong></p>
        <p style="margin:0;color:#94a3b8;font-size:12px;">${isTemp ? 'Temporary Password' : 'Password'}: <strong style="color:#10b981;font-size:16px;">${passwordOrTemp}</strong></p>
      </div>
      <p style="color:#64748b;font-size:12px;">Return to the PSO SmartTrack mobile app and sign in with these credentials.</p>
    </div>
  `;
  await dispatchEmail({
    toEmail: recipientEmail,
    toName: recipientName,
    subject: 'CDM SmartTrack — Your Account Password',
    htmlContent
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
        .select('id, email, staff_id')
        .or(`email.ilike.${cleanEmail}${resolvedStaffId ? `,staff_id.eq.${resolvedStaffId}` : ''}`)
        .maybeSingle();

      if (existing) {
        return res.status(400).json({ error: 'An admin with this email or Staff ID already exists.' });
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

      sendActivationEmail(cleanEmail, resolvedName, token, 'admin').catch(err =>
        console.error('Mail send error:', err.message)
      );

      return res.status(201).json({
        message: 'Registration successful! An activation link has been sent to your email.'
      });
    } else {
      const { data: existing } = await supabase
        .from('borrowers')
        .select('id, email, staff_id')
        .or(`email.ilike.${cleanEmail}${resolvedStaffId ? `,staff_id.eq.${resolvedStaffId}` : ''}`)
        .maybeSingle();

      if (existing) {
        return res.status(400).json({ error: 'A borrower with this email or ID is already registered.' });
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

      sendActivationEmail(cleanEmail, resolvedName, token, 'borrower').catch(err =>
        console.error('Mail send error:', err.message)
      );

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

app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const rawIdent = String(req.body?.identifier || req.body?.email || '').trim().toLowerCase();
    if (!rawIdent) {
      return res.status(400).json({ error: 'Please enter your registered Gmail address or Borrower ID.' });
    }

    const [borrowerRes, adminRes] = await Promise.all([
      supabase
        .from('borrowers')
        .select('*')
        .or(`email.ilike.${rawIdent},staff_id.ilike.${rawIdent}`)
        .maybeSingle(),
      supabase
        .from('profiles')
        .select('*')
        .or(`email.ilike.${rawIdent},staff_id.ilike.${rawIdent}`)
        .maybeSingle()
    ]);

    const borrower = borrowerRes.data;
    if (borrower && borrower.email) {
      let passToSend = borrower.password || '';
      let isTemp = false;
      if (!passToSend || passToSend.startsWith('$2')) {
        passToSend = `CDM-${Math.floor(100000 + Math.random() * 900000)}`;
        isTemp = true;
        await supabase.from('borrowers').update({ password: passToSend }).eq('id', borrower.id);
      }
      await sendPasswordRecoveryEmail(borrower.email, borrower.full_name, passToSend, isTemp);
      return res.json({
        message: `Your password has been sent to ${borrower.email}. Check Spam if not in Primary.`
      });
    }

    const admin = adminRes.data;
    if (admin && admin.email) {
      const tempPass = `CDM-${Math.floor(100000 + Math.random() * 900000)}`;
      const hashed = await bcrypt.hash(tempPass, 10);
      await supabase.from('profiles').update({ password_hash: hashed }).eq('id', admin.id);
      await sendPasswordRecoveryEmail(admin.email, admin.full_name, tempPass, true);
      return res.json({
        message: `A temporary password has been sent to ${admin.email}. Check Spam if not in Primary.`
      });
    }

    return res.status(404).json({ error: 'No account found with that Gmail address or Borrower ID.' });
  } catch (err) {
    console.error('Forgot password error:', err);
    return res.status(500).json({ error: err.message || 'Failed to send password recovery email.' });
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
      let cleanCategory = rawCategory.replace(/\[RECORDS_ONLY\]/ig, '').trim();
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

app.put('/api/catalog/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { sku, name, category, total_quantity, available_quantity } = req.body;
    const cleanSku = String(sku || '').trim();

    const updatePayload = {
      updated_at: new Date().toISOString()
    };
    if (cleanSku) updatePayload.sku = cleanSku;
    if (name !== undefined) updatePayload.name = String(name).trim();
    if (category !== undefined) updatePayload.category = String(category).trim();
    if (total_quantity !== undefined) updatePayload.total_quantity = parseInt(total_quantity, 10) || 0;
    if (available_quantity !== undefined) updatePayload.available_quantity = parseInt(available_quantity, 10) || 0;

    let query = supabase.from('items').update(updatePayload);
    if (/^[0-9a-f-]{36}$/i.test(id) || /^\d+$/.test(id)) {
      query = query.eq('id', id);
    } else {
      query = query.eq('sku', cleanSku || id);
    }

    let updateResult = await query.select().maybeSingle();
    if (updateResult.error && /available_quantity/i.test(updateResult.error.message || '')) {
      const legacyPayload = { ...updatePayload, availability: updatePayload.available_quantity };
      delete legacyPayload.available_quantity;
      let legacyQuery = supabase.from('items').update(legacyPayload);
      legacyQuery = (/^[0-9a-f-]{36}$/i.test(id) || /^\d+$/.test(id))
        ? legacyQuery.eq('id', id)
        : legacyQuery.eq('sku', cleanSku || id);
      updateResult = await legacyQuery.select().maybeSingle();
    }

    if (updateResult.error) throw updateResult.error;
    invalidateCache('catalog');
    res.json(updateResult.data || { updated: true });
  } catch (err) {
    console.error('Catalog PUT error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/catalog/:id', async (req, res) => {
  try {
    const { id } = req.params;
    let query = supabase.from('items').delete();
    if (/^[0-9a-f-]{36}$/i.test(id) || /^\d+$/.test(id)) {
      query = query.eq('id', id);
    } else {
      query = query.eq('sku', id);
    }
    const { error } = await query;
    if (error) throw error;
    invalidateCache('catalog');
    res.json({ deleted: true });
  } catch (err) {
    console.error('Catalog DELETE error:', err);
    res.status(500).json({ error: err.message });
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
    return res.json(data);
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

// Support both /api/auth/* and /api/* aliases so clients never hit a 404
app.post('/api/login', (req, res, next) => { req.url = '/api/auth/login'; app.handle(req, res, next); });
app.post('/api/register', (req, res, next) => { req.url = '/api/auth/register'; app.handle(req, res, next); });
app.post('/api/forgot-password', (req, res, next) => { req.url = '/api/auth/forgot-password'; app.handle(req, res, next); });

// Force all 404s and unhandled errors to return JSON instead of HTML (<)
app.use((req, res) => {
  res.status(404).json({ error: `Route not found: ${req.method} ${req.originalUrl}` });
});
app.use((err, req, res, next) => {
  console.error('Unhandled server error:', err);
  res.status(500).json({ error: err.message || 'Internal server error' });
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`SmartTrack Server active on port ${PORT}`));
