import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { firebaseAdmin } from '../../../integrations/firebase-admin/admin.js';
import { CLUB_ADMIN_ROLES, MESSAGING_STAFF_ROLES } from '@workspace/domain/roles';
import {
  AnnouncementSchema,
  CallUpSchema,
  ConversationActionSchema,
  CreateConversationSchema,
  CreateTeamSchema,
  ReadConversationSchema,
  SendMessageSchema,
  SoftDeleteMessageSchema,
  type AnnouncementInput,
  type CallUpInput,
  type ConversationActionInput,
  type CreateConversationInput,
  type CreateTeamInput,
  type SendMessageInput,
  type SoftDeleteMessageInput,
} from '@workspace/contracts';
import {
  canMessage,
  isMinor,
  type MessagingRole,
  type MessagingUser,
  type MessagingRecipient,
} from '@workspace/messaging';
import { validateBody } from '../../../shared/middleware/validate.js';

const firestore = firebaseAdmin.firestore();
export const messagingRouter = Router();
const staffRoles = new Set<MessagingRole>(MESSAGING_STAFF_ROLES);
const clubAdminRoles = new Set<string>(CLUB_ADMIN_ROLES);

function asyncRoute(handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler {
  return (req, res, next) => {
    void handler(req, res, next).catch(next);
  };
}

async function authUid(req: { headers: { authorization?: string } }): Promise<string | null> {
  const token = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.slice(7).trim()
    : '';
  if (!token) return null;
  try {
    return (await firebaseAdmin.auth().verifyIdToken(token)).uid;
  } catch (error) {
    console.warn(
      '[messaging] Firebase ID token verification failed:',
      error instanceof Error ? error.message : 'Unknown verification error',
    );
    return null;
  }
}

async function loadUser(uid: string): Promise<MessagingUser | null> {
  const [userSnap, athleteSnap] = await Promise.all([
    firestore.doc(`users/${uid}`).get(),
    firestore.doc(`athletes/${uid}`).get(),
  ]);
  if (!userSnap.exists && !athleteSnap.exists) return null;

  const user = userSnap.data() ?? {};
  const athlete = athleteSnap.data() ?? {};
  const memberships = await firestore.collection('club_members')
    .where('userId', '==', uid)
    .where('status', '==', 'active')
    .get();

  const role = (user.role || athlete.role || 'athlete') as MessagingRole;
  return {
    uid,
    role,
    clubIds: memberships.docs.map((doc) => doc.data().clubId).filter(Boolean),
    teamIds: memberships.docs.flatMap((doc) => [doc.data().teamId, doc.data().team].filter(Boolean)),
    dateOfBirth: athlete.dob || athlete.dateOfBirth || user.dateOfBirth,
    age: typeof athlete.age === 'number' ? athlete.age : typeof user.age === 'number' ? user.age : undefined,
    accountClaimed: userSnap.exists && user.accountClaimed !== false && athlete.accountClaimed !== false,
  };
}

function isStaffRole(role: MessagingRole) {
  return staffRoles.has(role);
}

function isClubAdminRole(role: MessagingRole) {
  return clubAdminRoles.has(role);
}

function dateMillis(value: unknown): number {
  if (value && typeof value === 'object' && 'toMillis' in value && typeof value.toMillis === 'function') {
    return value.toMillis();
  }
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value).getTime();
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

function normalizedType(type: unknown): 'direct' | 'team' | 'announcement' | 'request' {
  if (type === 'group' || type === 'team') return 'team';
  if (type === 'announcement') return 'announcement';
  if (type === 'request') return 'request';
  return 'direct';
}

function conversationTitle(data: FirebaseFirestore.DocumentData, uid: string): string {
  if (typeof data.title === 'string' && data.title) return data.title;
  if (typeof data.name === 'string' && data.name) return data.name;
  const memberIds: string[] = data.memberIds || data.participants || [];
  const otherId = memberIds.find((id) => id !== uid);
  const other = otherId ? data.participantInfo?.[otherId] : undefined;
  return other?.name || data.teamName || 'Conversation';
}

async function getClubAdminIds(clubId: string): Promise<string[]> {
  const [members, club] = await Promise.all([
    firestore.collection('club_members').where('clubId', '==', clubId).where('status', '==', 'active').get(),
    firestore.doc(`clubs/${clubId}`).get(),
  ]);
  const ids = members.docs
    .filter((doc) => staffRoles.has(doc.data().role) && ['club', 'admin'].includes(doc.data().role))
    .map((doc) => doc.data().userId);
  const safeguardingUid = club.data()?.safeguardingContactUid;
  if (safeguardingUid) ids.push(safeguardingUid);
  return [...new Set(ids)];
}

async function audit(action: string, actorId: string, data: Record<string, unknown> = {}) {
  await firestore.collection('auditLog').add({
    action,
    actorId,
    createdAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
    ...data,
  });
}

async function updateInbox(
  memberIds: string[],
  conversationId: string,
  title: string | Record<string, string>,
  type: string,
  preview: string,
  status: string,
  senderId: string,
) {
  const uniqueMemberIds = [...new Set(memberIds)];
  for (let start = 0; start < uniqueMemberIds.length; start += 450) {
    const batch = firestore.batch();
    for (const uid of uniqueMemberIds.slice(start, start + 450)) {
      batch.set(firestore.doc(`userInbox/${uid}/items/${conversationId}`), {
        title: typeof title === 'string' ? title : title[uid] || 'Conversation',
        type,
        preview,
        lastMessageAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
        unread: uid !== senderId,
        status,
      }, { merge: true });
    }
    await batch.commit();
  }
}

async function getDisplayName(uid: string): Promise<string> {
  const [user, athlete, scout, club] = await Promise.all([
    firestore.doc(`users/${uid}`).get(),
    firestore.doc(`athletes/${uid}`).get(),
    firestore.doc(`scouts/${uid}`).get(),
    firestore.doc(`clubs/${uid}`).get(),
  ]);
  const data = athlete.data() ?? scout.data() ?? club.data() ?? {};
  const account = user.data() ?? {};
  return data.name
    || data.clubName
    || [data.firstName, data.lastName].filter(Boolean).join(' ')
    || account.displayName
    || 'Conversation';
}

interface TeamRecord {
  id: string;
  name: string;
  clubId: string;
}

async function ensureTeamConversation(team: TeamRecord, clubName: string) {
  const members = await firestore.collection('club_members')
    .where('clubId', '==', team.clubId)
    .where('status', '==', 'active')
    .limit(500)
    .get();
  const roster = members.docs.filter((member) => {
    const data = member.data();
    const teamMatch = data.teamId === team.id || data.team === team.name || data.team === team.id;
    return teamMatch || isStaffRole(data.role as MessagingRole);
  });
  const memberIds = [...new Set(roster.map((member) => member.data().userId).filter(Boolean))];
  const conversationRef = firestore.doc(`conversations/club_${team.clubId}_team_${encodeURIComponent(team.name)}`);
  const existing = await conversationRef.get();
  const supervisorIds = await getClubAdminIds(team.clubId);
  const rosterHasMinor = roster.some((member) => member.data().role === 'athlete'
    && (member.data().age === undefined || member.data().age < 18));
  const data = {
    type: 'team',
    clubId: team.clubId,
    teamId: team.id,
    teamName: team.name,
    title: `${clubName} · ${team.name}`,
    name: `${clubName} · ${team.name}`,
    memberIds,
    supervisorIds,
    minorInvolved: rosterHasMinor,
    status: 'active',
    createdBy: existing.data()?.createdBy || supervisorIds[0] || '',
    createdAt: existing.data()?.createdAt || firebaseAdmin.firestore.FieldValue.serverTimestamp(),
    updatedAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
    ...(existing.data()?.lastMessage ? {} : { lastMessagePreview: existing.data()?.lastMessagePreview || '' }),
  };
  const existingData = existing.data();
  const needsSync = !existing.exists
    || existingData?.type !== data.type
    || existingData?.teamId !== data.teamId
    || existingData?.title !== data.title
    || JSON.stringify([...(existingData?.memberIds || [])].sort()) !== JSON.stringify([...memberIds].sort())
    || JSON.stringify([...(existingData?.supervisorIds || [])].sort()) !== JSON.stringify([...supervisorIds].sort());
  if (needsSync) await conversationRef.set(data, { merge: true });
  return conversationRef.id;
}

messagingRouter.get('/teams', asyncRoute(async (req, res) => {
  const uid = await authUid(req);
  if (!uid) return res.status(401).json({ error: 'Unauthorized' });
  const user = await loadUser(uid);
  if (!user || user.clubIds.length === 0) return res.json({ items: [] });

  const membershipDocs = await firestore.collection('club_members')
    .where('userId', '==', uid)
    .where('status', '==', 'active')
    .get();
  const items: Array<TeamRecord & { conversationId: string }> = [];
  for (const clubId of user.clubIds) {
    const [club, teamSnapshot, members] = await Promise.all([
      firestore.doc(`clubs/${clubId}`).get(),
      firestore.collection(`clubs/${clubId}/teams`).get(),
      firestore.collection('club_members').where('clubId', '==', clubId).where('status', '==', 'active').limit(500).get(),
    ]);
    const teamMap = new Map<string, TeamRecord>();
    teamSnapshot.docs.forEach((team) => {
      const name = team.data().name;
      if (typeof name === 'string' && name.trim()) {
        teamMap.set(team.id, { id: team.id, name: name.trim(), clubId });
      }
    });
    members.docs.forEach((member) => {
      const data = member.data();
      const name = typeof data.team === 'string' ? data.team.trim() : '';
      if (name && ![...teamMap.values()].some((team) => team.name.toLowerCase() === name.toLowerCase())) {
        teamMap.set(encodeURIComponent(name.toLowerCase()), { id: encodeURIComponent(name.toLowerCase()), name, clubId });
      }
    });

    const ownMembership = membershipDocs.docs.find((membership) => membership.data().clubId === clubId)?.data();
    for (const team of teamMap.values()) {
      const hasTeamAccess = isStaffRole(user.role)
        || user.role === 'scout'
        || ownMembership?.teamId === team.id
        || ownMembership?.team === team.name
        || ownMembership?.team === team.id;
      if (!hasTeamAccess) continue;
      const conversationId = await ensureTeamConversation(team, club.data()?.clubName || 'Club');
      items.push({ ...team, conversationId });
    }
  }
  return res.json({ items });
}));

messagingRouter.post('/teams', validateBody(CreateTeamSchema), async (req, res) => {
  const uid = await authUid(req);
  if (!uid) return res.status(401).json({ error: 'Unauthorized' });
  const user = await loadUser(uid);
  if (!user || !['club', 'admin'].includes(user.role) || !user.clubIds.includes(req.body.clubId)) {
    return res.status(403).json({ error: 'Only club admins can create a team for their club.' });
  }
  const { clubId, name } = req.body as CreateTeamInput;
  const teamId = encodeURIComponent(name.toLowerCase());
  const teamRef = firestore.doc(`clubs/${clubId}/teams/${teamId}`);
  const existing = await teamRef.get();
  if (existing.exists) return res.status(409).json({ error: 'A team with this name already exists.' });
  await teamRef.create({
    name,
    createdBy: uid,
    createdAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
    updatedAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
  });
  const club = await firestore.doc(`clubs/${clubId}`).get();
  const conversationId = await ensureTeamConversation({ id: teamId, name, clubId }, club.data()?.clubName || 'Club');
  return res.status(201).json({ teamId, conversationId });
});

messagingRouter.get('/conversations', asyncRoute(async (req, res) => {
  const uid = await authUid(req);
  if (!uid) return res.status(401).json({ error: 'Unauthorized' });

  const [modern, legacy, supervised, inboxSnapshot] = await Promise.all([
    firestore.collection('conversations').where('memberIds', 'array-contains', uid).limit(200).get(),
    firestore.collection('conversations').where('participants', 'array-contains', uid).limit(200).get(),
    firestore.collection('conversations').where('supervisorIds', 'array-contains', uid).limit(200).get(),
    firestore.collection(`userInbox/${uid}/items`).get(),
  ]);
  const userMembership = await loadUser(uid);
  if (!userMembership) return res.status(403).json({ error: 'Account profile not found.' });
  const docs = new Map<string, FirebaseFirestore.QueryDocumentSnapshot>();
  [...modern.docs, ...legacy.docs, ...supervised.docs].forEach((conversation) => docs.set(conversation.id, conversation));
  const inboxItems = new Map(inboxSnapshot.docs.map((item) => [item.id, item.data()]));

  const items = [...docs.values()].flatMap((snapshot) => {
    const data = snapshot.data();
    const memberIds: string[] = data.memberIds || data.participants || [];
    const supervisedAccess = (data.supervisorIds || []).includes(uid);
    if (!memberIds.includes(uid) && !supervisedAccess) return [];
    const membership = userMembership.clubIds.includes(data.clubId)
      || supervisedAccess;
    if (data.clubId && !membership) return [];
    const lastMessageAt = data.lastMessageAt || data.updatedAt || data.createdAt || null;
    const senderId = data.lastSenderId;
    const lastReadAt = data.lastReadAt?.[uid];
    const inbox = inboxItems.get(snapshot.id);
    const unread = typeof inbox?.unread === 'boolean'
      ? inbox.unread
      : Boolean(senderId && senderId !== uid && dateMillis(lastMessageAt) > dateMillis(lastReadAt));
    return [{
      id: snapshot.id,
      title: inbox?.title || conversationTitle(data, uid),
      type: normalizedType(data.type),
      preview: inbox?.preview || data.lastMessagePreview || data.lastMessage || '',
      lastMessageAt,
      unread,
      status: data.status || inbox?.status || 'active',
    }];
  }).sort((a, b) => dateMillis(b.lastMessageAt) - dateMillis(a.lastMessageAt));

  return res.json({ items, currentUser: { role: userMembership.role, clubIds: userMembership.clubIds } });
}));

messagingRouter.get('/conversations/:conversationId', async (req, res) => {
  const uid = await authUid(req);
  if (!uid) return res.status(401).json({ error: 'Unauthorized' });
  const ref = firestore.doc(`conversations/${req.params.conversationId}`);
  const snapshot = await ref.get();
  if (!snapshot.exists) return res.status(404).json({ error: 'Conversation not found.' });
  const conversation = snapshot.data()!;
  const memberIds: string[] = conversation.memberIds || conversation.participants || [];
  if (!memberIds.includes(uid)
    && !(conversation.supervisorIds || []).includes(uid)) {
    return res.status(403).json({ error: 'You cannot access this conversation.' });
  }
  const member = await loadUser(uid);
  if (conversation.clubId && (!member || !member.clubIds.includes(conversation.clubId))
    && !(conversation.supervisorIds || []).includes(uid)) {
    return res.status(403).json({ error: 'You are no longer a member of this club.' });
  }
  const [createdAtMessages, legacyMessages] = await Promise.all([
    ref.collection('messages').orderBy('createdAt', 'desc').limit(50).get(),
    ref.collection('messages').orderBy('timestamp', 'desc').limit(50).get(),
  ]);
  const messages = new Map<string, Record<string, unknown>>();
  [...createdAtMessages.docs, ...legacyMessages.docs].forEach((message) => {
    const data = message.data();
    messages.set(message.id, {
      id: message.id,
      senderId: data.senderId,
      text: data.text || data.content || '',
      createdAt: data.createdAt || data.timestamp || null,
      deleted: data.deleted === true || data.isDeleted === true,
    });
  });
  const normalizedMessages = [...messages.values()]
    .sort((a, b) => dateMillis(a.createdAt) - dateMillis(b.createdAt))
    .slice(-50);
  return res.json({
    conversation: {
      id: snapshot.id,
      type: normalizedType(conversation.type),
      status: conversation.status || 'active',
      title: conversationTitle(conversation, uid),
      minorInvolved: conversation.minorInvolved === true,
      requesterId: conversation.requesterId,
      recipientId: conversation.recipientId,
      memberIds: conversation.memberIds || conversation.participants || [],
    },
    messages: normalizedMessages,
  });
});

messagingRouter.post('/conversations/read', async (req, res) => {
  const uid = await authUid(req);
  if (!uid) return res.status(401).json({ error: 'Unauthorized' });
  const parsed = ReadConversationSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Conversation ID is required.' });
  const ref = firestore.doc(`conversations/${parsed.data.conversationId}`);
  const snapshot = await ref.get();
  if (!snapshot.exists) return res.status(404).json({ error: 'Conversation not found.' });
  const data = snapshot.data()!;
  const memberIds: string[] = data.memberIds || data.participants || [];
  if (!memberIds.includes(uid)
    && !(data.supervisorIds || []).includes(uid)) {
    return res.status(403).json({ error: 'You cannot access this conversation.' });
  }
  const member = await loadUser(uid);
  if (data.clubId && (!member || !member.clubIds.includes(data.clubId))
    && !(data.supervisorIds || []).includes(uid)) {
    return res.status(403).json({ error: 'You are no longer a member of this club.' });
  }
  const batch = firestore.batch();
  batch.set(firestore.doc(`userInbox/${uid}/items/${ref.id}`), { unread: false }, { merge: true });
  if ((data.memberIds || data.participants || []).includes(uid)) {
    batch.update(ref, { [`lastReadAt.${uid}`]: new Date().toISOString() });
  }
  await batch.commit();
  return res.json({ ok: true });
});

messagingRouter.get('/contacts', async (req, res) => {
  const uid = await authUid(req);
  if (!uid) return res.status(401).json({ error: 'Unauthorized' });
  const sender = await loadUser(uid);
  if (!sender) return res.status(403).json({ error: 'Account profile not found.' });

  let candidates: Array<{
    uid: string;
    clubId: string;
    name: string;
    role: MessagingRole;
    photoUrl?: string;
    dateOfBirth?: string;
    age?: number;
    accountClaimed: boolean;
  }> = [];
  if (isStaffRole(sender.role) || sender.role === 'athlete') {
    if (sender.clubIds.length === 0) return res.json({ items: [] });
    const memberships = await firestore.collection('club_members')
      .where('clubId', 'in', sender.clubIds.slice(0, 10))
      .where('status', '==', 'active')
      .limit(150)
      .get();
    const members = new Map<string, { uid: string; clubId: string; role: MessagingRole }>();
    memberships.docs.forEach((member) => {
      const data = member.data();
      if (data.userId && data.clubId && data.userId !== uid) {
        members.set(data.userId, { uid: data.userId, clubId: data.clubId, role: data.role || 'athlete' });
      }
    });
    candidates = await Promise.all([...members.values()].map(async (member) => {
      const [user, athlete, scout] = await Promise.all([
        firestore.doc(`users/${member.uid}`).get(),
        firestore.doc(`athletes/${member.uid}`).get(),
        firestore.doc(`scouts/${member.uid}`).get(),
      ]);
      const userData = user.data() ?? {};
      const profile = athlete.data() ?? scout.data() ?? {};
      const role = (userData.role || member.role) as MessagingRole;
      return {
        uid: member.uid,
        clubId: member.clubId,
        role,
        name: profile.name || [profile.firstName, profile.lastName].filter(Boolean).join(' ') || userData.displayName || 'Member',
        photoUrl: profile.photoUrl || userData.photoUrl,
        dateOfBirth: profile.dob || profile.dateOfBirth || userData.dateOfBirth,
        age: typeof profile.age === 'number' ? profile.age : undefined,
        accountClaimed: user.exists && userData.accountClaimed !== false,
      };
    }));
  } else if (sender.role === 'scout') {
    const athletes = await firestore.collection('athletes').limit(200).get();
    candidates = await Promise.all(athletes.docs.map(async (athlete) => {
      const data = athlete.data();
      const userId = data.uid || athlete.id;
      const user = await firestore.doc(`users/${userId}`).get();
      return {
        uid: userId,
        clubId: data.affiliatedClubId || 'unaffiliated',
        role: 'athlete' as const,
        name: [data.firstName, data.lastName].filter(Boolean).join(' ') || 'Athlete',
        photoUrl: data.photoUrl,
        dateOfBirth: data.dob || data.dateOfBirth,
        age: typeof data.age === 'number' ? data.age : undefined,
        accountClaimed: user.exists && user.data()?.accountClaimed !== false,
      };
    })).then((items) => items.filter((candidate) => candidate.uid !== uid));
  }

  const people = candidates.map((candidate) => {
    const target: MessagingRecipient = {
      uid: candidate.uid,
      role: candidate.role,
      clubIds: [candidate.clubId],
      dateOfBirth: candidate.dateOfBirth,
      age: candidate.age,
      accountClaimed: candidate.accountClaimed,
      ...(candidate.accountClaimed ? {} : { unclaimedOrInvited: true }),
    };
    const permission = canMessage(sender, target, { clubId: candidate.clubId, conversationType: 'direct' });
    return { ...candidate, allowed: permission.allowed, mode: permission.mode, reason: permission.reason };
  });
  return res.json({ items: people });
});

messagingRouter.post('/conversations', validateBody(CreateConversationSchema), async (req, res) => {
  const senderId = await authUid(req);
  if (!senderId) return res.status(401).json({ error: 'Unauthorized' });

  const { recipientId, clubId, teamId, type, text } = req.body as CreateConversationInput;
  if (type === 'request' && (!recipientId || !text)) {
    return res.status(400).json({ error: 'A recipient and introductory message are required.' });
  }
  if (type === 'direct' && !recipientId) {
    return res.status(400).json({ error: 'A recipient is required.' });
  }
  if (type === 'team' && !teamId) {
    return res.status(400).json({ error: 'A team is required.' });
  }

  const sender = await loadUser(senderId);
  if (!sender) return res.status(403).json({ error: 'Account profile not found.' });
  if ((type === 'team' || type === 'announcement') && !isStaffRole(sender.role)) {
    return res.status(403).json({ error: 'Only club staff can create this conversation.' });
  }

  let recipient: MessagingRecipient | null = null;
  if (recipientId) {
    recipient = await loadUser(recipientId);
    if (!recipient) return res.status(404).json({ error: 'Recipient not found.' });
  }

  if (type === 'announcement') {
    if (!isStaffRole(sender.role)) return res.status(403).json({ error: 'Only staff can create announcements.' });
    if (!sender.clubIds.includes(clubId)) return res.status(403).json({ error: 'You are not in this club.' });
  }

  if (recipient) {
    const permission = canMessage(sender, recipient, { clubId, teamId, conversationType: type });
    if (!permission.allowed) return res.status(403).json({ error: permission.reason });
  }
  if (type === 'request') {
    const dailyLimit = Math.max(1, Number(process.env.SCOUT_REQUESTS_PER_DAY || 5));
    const dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    const rateLimitRef = firestore.doc(`messagingRateLimits/${senderId}_${dayStart.toISOString().slice(0, 10)}`);
    const withinLimit = await firestore.runTransaction(async (transaction) => {
      const current = await transaction.get(rateLimitRef);
      const count = current.data()?.requestCount || 0;
      if (count >= dailyLimit) return false;
      transaction.set(rateLimitRef, {
        requestCount: count + 1,
        updatedAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
      return true;
    });
    if (!withinLimit) {
      return res.status(429).json({ error: `You can send up to ${dailyLimit} new message requests per day.` });
    }
  }

  if (recipient && type === 'direct') {
    const [modern, legacy] = await Promise.all([
      firestore.collection('conversations').where('memberIds', 'array-contains', senderId).limit(200).get(),
      firestore.collection('conversations').where('participants', 'array-contains', senderId).limit(200).get(),
    ]);
    const existing = [...modern.docs, ...legacy.docs].find((item) => {
      const data = item.data();
      const ids: string[] = data.memberIds || data.participants || [];
      return ids.includes(recipientId!) && ['direct', 'group'].includes(data.type)
        && (data.status || 'active') === 'active';
    });
    if (existing) return res.status(200).json({ conversationId: existing.id });
  }

  if (sender.role !== 'scout' && !sender.clubIds.includes(clubId)) {
    return res.status(403).json({ error: 'You are not in this club.' });
  }

  const memberIds: string[] = recipient
    ? [...new Set([senderId, recipientId!])]
    : type === 'team' ? [] : [senderId];
  if (type === 'team') {
    const roster = await firestore.collection('club_members')
      .where('clubId', '==', clubId)
      .where('status', '==', 'active')
      .limit(500)
      .get();
    const rosterIds = roster.docs
      .filter((member) => {
        const data = member.data();
        return data.teamId === teamId || data.team === teamId
          || ['club', 'admin'].includes(data.role);
      })
      .map((member) => member.data().userId)
      .filter(Boolean);
    memberIds.splice(0, memberIds.length, ...new Set([senderId, ...rosterIds]));
  }
  const supervisorIds = type === 'team' || (recipient && isMinor(recipient))
    ? await getClubAdminIds(clubId)
    : [];

  const minorInvolved = recipient ? isMinor(sender) || isMinor(recipient) : false;

  const conversationRef = firestore.collection('conversations').doc();
  const title = type === 'team'
    ? (await firestore.doc(`clubs/${clubId}/teams/${teamId}`).get()).data()?.name || teamId
    : recipientId ? await getDisplayName(recipientId) : 'Club announcement';
  const conversationData: Record<string, unknown> = {
    type,
    clubId,
    ...(teamId ? { teamId } : {}),
    memberIds,
    supervisorIds,
    minorInvolved,
    status: type === 'request' ? 'pending' : 'active',
    createdBy: senderId,
    title,
    createdAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
    lastMessageAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
    lastMessagePreview: text || '',
  };
  if (recipientId) {
    conversationData.recipientId = recipientId;
    if (type === 'request') conversationData.requesterId = senderId;
  }
  await conversationRef.set(conversationData);

  if (type === 'request' && text) {
    await conversationRef.collection('messages').add({
      senderId,
      text,
      createdAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
    });
  }

  await updateInbox(
    memberIds,
    conversationRef.id,
    recipientId ? {
      [senderId]: await getDisplayName(recipientId),
      [recipientId]: await getDisplayName(senderId),
    } : title,
    type,
    text || '',
    type === 'request' ? 'pending' : 'active',
    senderId,
  );
  await audit('conversation_created', senderId, { conversationId: conversationRef.id, clubId, type });

  return res.status(201).json({ conversationId: conversationRef.id });
});

messagingRouter.post('/messages', validateBody(SendMessageSchema), async (req, res) => {
  const senderId = await authUid(req);
  if (!senderId) return res.status(401).json({ error: 'Unauthorized' });

  const { conversationId, text } = req.body as SendMessageInput;
  const conversationRef = firestore.doc(`conversations/${conversationId}`);
  const conversationSnap = await conversationRef.get();
  if (!conversationSnap.exists) return res.status(404).json({ error: 'Conversation not found.' });

  const conversation = conversationSnap.data()!;
  const memberIds: string[] = conversation.memberIds || conversation.participants || [];
  if (!memberIds.includes(senderId)) return res.status(403).json({ error: 'You are not a member of this conversation.' });
  const sender = await loadUser(senderId);
  if (conversation.clubId && (!sender || !sender.clubIds.includes(conversation.clubId))
    && !(conversation.supervisorIds || []).includes(senderId)) {
    return res.status(403).json({ error: 'You are no longer a member of this club.' });
  }
  if (conversation.type === 'announcement' && (!sender || !isClubAdminRole(sender.role))) {
    return res.status(403).json({ error: 'Only club admins can post announcements.' });
  }
  const status = conversation.status || 'active';
  if (status === 'pending') {
    if (conversation.requesterId !== senderId) return res.status(403).json({ error: 'Waiting for a reply.' });
    const existing = await conversationRef.collection('messages').limit(1).get();
    if (!existing.empty) return res.status(403).json({ error: 'The introductory request has already been sent.' });
  }
  if (!['active', 'pending'].includes(status)) {
    return res.status(403).json({ error: 'This conversation is not active.' });
  }

  const now = new Date().toISOString();
  await conversationRef.collection('messages').add({
    senderId,
    senderName: sender ? await getDisplayName(senderId) : 'Member',
    text,
    content: text,
    timestamp: now,
    createdAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
  });
  await conversationRef.update({
    lastMessageAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
    lastMessage: text,
    lastSenderId: senderId,
    lastMessagePreview: text,
  });
  await updateInbox(
    memberIds,
    conversationId,
    Object.fromEntries(memberIds.map((uid) => [uid, conversationTitle(conversation, uid)])),
    normalizedType(conversation.type),
    text,
    status,
    senderId,
  );

  return res.status(201).json({ ok: true });
});

messagingRouter.post('/requests/action', validateBody(ConversationActionSchema), async (req, res) => {
  const uid = await authUid(req);
  if (!uid) return res.status(401).json({ error: 'Unauthorized' });

  const { conversationId, action, reportReason } = req.body as ConversationActionInput;
  const ref = firestore.doc(`conversations/${conversationId}`);
  const snap = await ref.get();
  if (!snap.exists) return res.status(404).json({ error: 'Conversation not found.' });
  const conversation = snap.data()!;
  if (conversation.type !== 'request' || conversation.recipientId !== uid) {
    return res.status(403).json({ error: 'Only the request recipient can perform this action.' });
  }

  if (action === 'accept') {
    await ref.update({ type: 'direct', status: 'active', requesterId: null, recipientId: null });
  } else {
    await ref.update({ status: action === 'block' ? 'blocked' : 'declined' });
  }

  if (action === 'block') {
    await firestore.doc(`blocks/${uid}/blocked/${conversation.requesterId}`).set({
      blockedUid: conversation.requesterId,
      blockedAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
    });
  }
  if (action === 'block' || reportReason) {
    await firestore.collection('reports').add({
      reporterId: uid,
      conversationId,
      reason: reportReason || 'User blocked',
      createdAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
    });
  }
  await audit(`request_${action}`, uid, { conversationId });

  return res.json({ ok: true });
});

messagingRouter.post('/messages/delete', validateBody(SoftDeleteMessageSchema), async (req, res) => {
  const uid = await authUid(req);
  if (!uid) return res.status(401).json({ error: 'Unauthorized' });
  const { conversationId, messageId } = req.body as SoftDeleteMessageInput;
  const conversationRef = firestore.doc(`conversations/${conversationId}`);
  const conversationSnap = await conversationRef.get();
  if (!conversationSnap.exists) return res.status(404).json({ error: 'Conversation not found.' });
  const staff = await loadUser(uid);
  if (!staff || !isStaffRole(staff.role)) return res.status(403).json({ error: 'Only staff can delete messages.' });
  if (!staff.clubIds.includes(conversationSnap.data()?.clubId)) {
    return res.status(403).json({ error: 'You are not in this club.' });
  }
  const messageRef = conversationRef.collection('messages').doc(messageId);
  await messageRef.update({
    deleted: true,
    deletedBy: uid,
    deletedAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
  });
  await audit('message_deleted', uid, { conversationId, messageId });
  return res.json({ ok: true });
});

messagingRouter.post('/announcements', validateBody(AnnouncementSchema), async (req, res) => {
  const uid = await authUid(req);
  if (!uid) return res.status(401).json({ error: 'Unauthorized' });
  const staff = await loadUser(uid);
  if (!staff || !isClubAdminRole(staff.role)) return res.status(403).json({ error: 'Only club admins can create announcements.' });
  const body = req.body as AnnouncementInput;
  if (!staff.clubIds.includes(body.clubId)) return res.status(403).json({ error: 'You are not in this club.' });

  let memberIds: string[] = body.userIds ?? [];
  if (body.audience === 'club') {
    const snapshot = await firestore.collection('club_members').where('clubId', '==', body.clubId).where('status', '==', 'active').get();
    memberIds = snapshot.docs.map((doc) => doc.data().userId);
  } else if (body.audience === 'team') {
    const snapshot = await firestore.collection('club_members')
      .where('clubId', '==', body.clubId)
      .where('teamId', '==', body.teamId)
      .where('status', '==', 'active')
      .get();
    memberIds = snapshot.docs.map((doc) => doc.data().userId);
  }
  memberIds = [...new Set([uid, ...memberIds])];

  const ref = await firestore.collection('conversations').add({
    type: 'announcement',
    clubId: body.clubId,
    ...(body.teamId ? { teamId: body.teamId } : {}),
    memberIds,
    supervisorIds: await getClubAdminIds(body.clubId),
    minorInvolved: false,
    status: 'active',
    createdBy: uid,
    createdAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
    lastMessageAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
    lastMessagePreview: body.text,
  });
  await ref.collection('messages').add({
    senderId: uid,
    text: body.text,
    createdAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
  });
  await updateInbox(memberIds, ref.id, body.teamId ? 'Team announcement' : 'Club announcement', 'announcement', body.text, 'active', uid);
  await audit('announcement_created', uid, { conversationId: ref.id, clubId: body.clubId, source: body.source, sourceId: body.sourceId });
  return res.status(201).json({ conversationId: ref.id });
});

messagingRouter.post('/call-ups', validateBody(CallUpSchema), async (req, res) => {
  const uid = await authUid(req);
  if (!uid) return res.status(401).json({ error: 'Unauthorized' });
  const staff = await loadUser(uid);
  if (!staff || !isStaffRole(staff.role)) return res.status(403).json({ error: 'Only staff can send call-ups.' });
  const body = req.body as CallUpInput;

  const fixture = await firestore.doc(`matches/${body.fixtureId}`).get();
  const clubId = fixture.data()?.clubId;
  if (!clubId || !staff.clubIds.includes(clubId)) return res.status(403).json({ error: 'Invalid fixture or club access.' });

  const ref = await firestore.collection('conversations').add({
    type: 'announcement',
    clubId,
    memberIds: [...new Set([uid, ...body.userIds])],
    supervisorIds: await getClubAdminIds(clubId),
    minorInvolved: false,
    status: 'active',
    createdBy: uid,
    createdAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
    lastMessageAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
    lastMessagePreview: body.text,
  });
  await ref.collection('messages').add({
    senderId: uid,
    text: body.text,
    createdAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
  });
  await updateInbox(
    [...new Set([uid, ...body.userIds])],
    ref.id,
    'Match call-up',
    'announcement',
    body.text,
    'active',
    uid,
  );
  await audit('lineup_call_up', uid, { conversationId: ref.id, fixtureId: body.fixtureId });
  return res.status(201).json({ conversationId: ref.id });
});
