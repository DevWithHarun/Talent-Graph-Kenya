import { Router } from 'express';
import { z } from 'zod';
import { firebaseAdmin } from '../lib/firebase.js';

const squadInvitationSchema = z.object({
  clubId: z.string().trim().min(1).max(150),
  playerName: z.string().trim().min(2).max(100),
  position: z.enum(['GK', 'DEF', 'MID', 'WNG', 'FWD', 'STR']),
  age: z.number().int().min(1).max(100),
  phone: z.string().trim().min(7).max(24),
  guardianPhone: z.string().trim().max(24).optional().default(''),
  email: z.union([z.string().trim().email(), z.literal('')]).optional().default(''),
  teamName: z.string().trim().min(1).max(100),
}).superRefine((invite, context) => {
  if (invite.age < 18 && !invite.guardianPhone.trim()) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['guardianPhone'],
      message: 'A parent or guardian phone number is required for players under 18.',
    });
  }
});

function normalizePhone(phone: string) {
  const clean = phone.replace(/[\s\-().]/g, '');
  if (clean.startsWith('+')) return clean;
  if (clean.startsWith('00')) return `+${clean.slice(2)}`;
  if (clean.startsWith('0') && clean.length === 10) return `+254${clean.slice(1)}`;
  if (clean.length === 9 && !clean.startsWith('0')) return `+254${clean}`;
  return `+${clean}`;
}

async function sendInvitationSms(phone: string, message: string) {
  const username = process.env.BULKSMS_USERNAME;
  const password = process.env.BULKSMS_PASSWORD;
  if (!username || !password) {
    throw new Error('SMS delivery is not configured on the server.');
  }

  const response = await fetch('https://api.bulksms.com/v1/messages', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify([{
      to: normalizePhone(phone),
      body: message,
      from: process.env.BULKSMS_SENDER_ID || 'TalentGraph',
      encoding: 'UNICODE',
    }]),
  });

  if (!response.ok) {
    throw new Error(`SMS provider returned HTTP ${response.status}.`);
  }

  const results = await response.json() as { status?: { type?: string } }[];
  if (!Array.isArray(results) || results[0]?.status?.type === 'ERROR') {
    throw new Error('SMS provider did not accept the invitation message.');
  }
}

export const squadInvitationsRouter = Router();

squadInvitationsRouter.post('/', async (req, res) => {
  const authorization = req.headers.authorization;
  const token = authorization?.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  if (!token) return res.status(401).json({ error: 'Unauthorized' });

  let decodedToken;
  try {
    decodedToken = await firebaseAdmin.auth().verifyIdToken(token);
  } catch {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const parsed = squadInvitationSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: parsed.error.issues[0]?.message || 'Invalid invitation details.',
    });
  }

  const invitation = parsed.data;
  if (invitation.age < 18 && !invitation.guardianPhone.trim()) {
    return res.status(400).json({ error: 'A parent or guardian phone number is required for players under 18.' });
  }

  const firestore = firebaseAdmin.firestore();

  try {
    const membershipSnapshot = await firestore.collection('club_members')
      .where('userId', '==', decodedToken.uid)
      .where('clubId', '==', invitation.clubId)
      .where('status', '==', 'active')
      .get();
    const isClubAdmin = membershipSnapshot.docs.some((member) => {
      const role = member.data().role;
      return role === 'admin' || role === 'club';
    });
    if (!isClubAdmin) return res.status(403).json({ error: 'Only an active club admin can invite squad players.' });

    const [clubSnapshot, adminSnapshot] = await Promise.all([
      firestore.doc(`clubs/${invitation.clubId}`).get(),
      firestore.doc(`users/${decodedToken.uid}`).get(),
    ]);
    const clubName = clubSnapshot.data()?.clubName || 'Your club';
    const adminName = adminSnapshot.data()?.displayName
      || decodedToken.name
      || decodedToken.email
      || 'Club Admin';
    const publicAppUrl = process.env.PUBLIC_APP_URL || req.get('origin') || 'https://talent-graph.vercel.app';
    const inviteRef = firestore.collection('squad_invites').doc();
    const ghostRef = firestore.collection('ghost_players').doc();
    const createdAt = new Date().toISOString();
    const inviteUrl = new URL(`/join/squad/${inviteRef.id}`, publicAppUrl).toString();

    const batch = firestore.batch();
    batch.set(inviteRef, {
      playerName: invitation.playerName,
      position: invitation.position,
      age: invitation.age,
      phone: normalizePhone(invitation.phone),
      guardianPhone: invitation.guardianPhone ? normalizePhone(invitation.guardianPhone) : null,
      email: invitation.email || null,
      teamName: invitation.teamName,
      clubId: invitation.clubId,
      clubName,
      coachId: decodedToken.uid,
      coachName: adminName,
      ghostPlayerId: ghostRef.id,
      inviteUrl,
      status: 'pending',
      smsStatus: 'sending',
      createdAt,
    });
    batch.set(ghostRef, {
      id: ghostRef.id,
      name: invitation.playerName,
      position: invitation.position,
      age: invitation.age,
      phone: normalizePhone(invitation.phone),
      guardianPhone: invitation.guardianPhone ? normalizePhone(invitation.guardianPhone) : null,
      email: invitation.email || null,
      team: invitation.teamName,
      clubId: invitation.clubId,
      clubName,
      coachId: decodedToken.uid,
      coachName: adminName,
      matchStats: [],
      claimed: false,
      invited: true,
      squadInviteId: inviteRef.id,
      createdAt,
    });
    await batch.commit();

    const smsBody = [
      `Talent Graph invitation for ${clubName}`,
      `Hi ${invitation.playerName}, ${adminName} has invited you to join ${clubName} (${invitation.teamName}) as ${invitation.position}.`,
      'Create or claim your profile, then accept the invite. Your profile is not shared with the club until you accept.',
      `Accept your invite: ${inviteUrl}`,
      'Reply STOP to opt out.',
    ].join('\n');

    try {
      await sendInvitationSms(invitation.phone, smsBody);
      await inviteRef.update({ smsStatus: 'sent', smsSentAt: new Date().toISOString() });
    } catch (error) {
      console.error('[Squad invitations] SMS delivery failed:', error instanceof Error ? error.message : 'Unknown error');
      await inviteRef.update({ smsStatus: 'failed' });
      return res.status(502).json({
        error: 'The invite was saved, but the SMS could not be sent. Check the SMS service configuration and try again.',
        inviteId: inviteRef.id,
      });
    }

    return res.status(201).json({ success: true, inviteId: inviteRef.id, inviteUrl, smsStatus: 'sent' });
  } catch (error) {
    console.error('[Squad invitations] Failed to create invitation:', error instanceof Error ? error.message : 'Unknown error');
    return res.status(500).json({ error: 'Could not create the squad invitation.' });
  }
});
