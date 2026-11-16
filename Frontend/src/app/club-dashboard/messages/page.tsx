'use client';

import { Suspense, useState, useCallback, useEffect, useMemo } from 'react';
import { useSearchParams, useRouter } from '@/lib/navigation';
import { MessagesHub } from '@/components/messaging/messages-hub';
import { BroadcastDialog } from '@/components/messaging/broadcast-dialog';
import { Button } from '@/components/ui/button';
import { Loader2, Megaphone, MessageSquare, Users } from 'lucide-react';
import { useUser, useFirestore, useCollection, useMemoFirebase } from '@/firebase';
import { collection, query, where, doc, getDoc, setDoc } from 'firebase/firestore';
import type { ClubMember } from '@/lib/types';

type MessagesView = 'all' | 'group' | 'direct';

interface SquadTeamPlayer {
  uid: string;
  team?: string;
  fullName?: string;
  status?: string;
}

function TeamChatView({ clubId, clubName }: { clubId: string; clubName: string }) {
  const { user } = useUser();
  const firestore = useFirestore();
  const [selectedTeam, setSelectedTeam] = useState('');
  const [conversationId, setConversationId] = useState<string>();
  const [creatingTeam, setCreatingTeam] = useState('');
  const [chatError, setChatError] = useState('');

  const membersQuery = useMemoFirebase(
    () => firestore
      ? query(collection(firestore, 'club_members'), where('clubId', '==', clubId))
      : null,
    [firestore, clubId]
  );
  const squadQuery = useMemoFirebase(
    () => firestore ? collection(firestore, 'clubs', clubId, 'squad') : null,
    [firestore, clubId]
  );
  const { data: memberData } = useCollection<ClubMember>(membersQuery);
  const { data: squadData } = useCollection<SquadTeamPlayer>(squadQuery);
  const rawMembers = memberData ?? [];
  const squad = squadData ?? [];
  const members = useMemo(() => rawMembers.filter(member => member.status === 'active'), [rawMembers]);
  const teams = useMemo(() => Array.from(new Set([
    ...members.map(member => member.team?.trim()),
    ...squad.map(player => player.team?.trim()),
  ].filter((team): team is string => Boolean(team)))).sort((a, b) => a.localeCompare(b)), [members, squad]);

  useEffect(() => {
    if (!teams.includes(selectedTeam)) {
      const nextTeam = teams[0] || '';
      if (selectedTeam !== nextTeam) {
        setSelectedTeam(nextTeam);
      }
      if (conversationId) {
        setConversationId(undefined);
      }
    }
  }, [teams, selectedTeam, conversationId]);

  const openTeamChat = async (teamName: string) => {
    if (!firestore || !user?.uid) return;
    setCreatingTeam(teamName);
    setChatError('');
    try {
      const teamPlayerIds = new Set(squad
        .filter(player => player.team?.trim() === teamName && (!player.status || player.status === 'active'))
        .map(player => player.uid));
      members.forEach(member => {
        if (member.team?.trim() === teamName || member.role === 'admin') teamPlayerIds.add(member.userId);
      });
      teamPlayerIds.add(user.uid);

      const participantInfo: Record<string, { name: string; role: string; photoUrl?: string }> = {};
      const participantRoles: Record<string, string> = {};
      members.filter(member => teamPlayerIds.has(member.userId)).forEach(member => {
        participantInfo[member.userId] = {
          name: member.displayName || 'Club member',
          role: member.role,
          ...(member.photoUrl ? { photoUrl: member.photoUrl } : {}),
        };
        participantRoles[member.userId] = member.role;
      });
      squad
        .filter(player => teamPlayerIds.has(player.uid) && !participantInfo[player.uid])
        .forEach(player => {
          participantInfo[player.uid] = { name: player.fullName || 'Player', role: 'athlete' };
          participantRoles[player.uid] = 'athlete';
        });
      participantInfo[user.uid] = {
        name: user.displayName || user.email || 'Club admin',
        role: 'club',
        ...(user.photoURL ? { photoUrl: user.photoURL } : {}),
      };
      participantRoles[user.uid] = 'club';

      const id = `club_${clubId}_team_${encodeURIComponent(teamName)}`;
      const conversationRef = doc(firestore, 'conversations', id);
      const existing = await getDoc(conversationRef);
      const conversationData = {
        type: 'group',
        name: `${clubName} · ${teamName}`,
        teamName,
        clubId,
        participants: Array.from(teamPlayerIds),
        participantInfo,
        participantRoles,
        updatedAt: new Date().toISOString(),
      };

      if (existing.exists()) {
        if (!existing.data().participants?.includes(user.uid)) {
          throw new Error('You are not a participant in this team conversation.');
        }
        await setDoc(conversationRef, conversationData, { merge: true });
      } else {
        await setDoc(conversationRef, {
          ...conversationData,
          lastMessage: null,
          lastMessageAt: null,
          lastSenderId: null,
          lastReadAt: {},
          createdAt: new Date().toISOString(),
        });
      }

      setSelectedTeam(teamName);
      setConversationId(id);
    } catch (error) {
      setChatError(error instanceof Error ? error.message : 'Could not open this team conversation.');
    } finally {
      setCreatingTeam('');
    }
  };

  if (!teams.length) {
    return (
      <div className="rounded-2xl border border-dashed border-[#E3EAEF] bg-white p-8 text-center dark:border-slate-700 dark:bg-[#111C25]">
        <Users className="mx-auto h-8 w-8 text-[#08806B]" />
        <p className="mt-3 text-sm font-bold text-[#0B1B2B] dark:text-slate-100">No teams have been set up yet</p>
        <p className="mt-1 text-xs text-[#5B6B7A] dark:text-slate-400">Add players to a team to start its group chat.</p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2" aria-label="Club teams">
        {teams.map(team => (
          <button
            type="button"
            key={team}
            onClick={() => openTeamChat(team)}
            disabled={Boolean(creatingTeam)}
            aria-pressed={selectedTeam === team && Boolean(conversationId)}
            className={`inline-flex min-h-10 items-center gap-2 rounded-xl border px-3 py-2 text-xs font-bold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00B38F] ${
              selectedTeam === team && conversationId
                ? 'border-[#00B38F] bg-[#E6F7F3] text-[#08806B]'
                : 'border-[#E3EAEF] bg-white text-[#5B6B7A] hover:bg-slate-50 dark:border-slate-700 dark:bg-[#111C25] dark:text-slate-300'
            }`}
          >
            <Users className="h-4 w-4" />
            {team}
            {creatingTeam === team && <span className="sr-only">Opening</span>}
          </button>
        ))}
      </div>
      {chatError && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-xs font-semibold text-red-700">{chatError}</p>}
      {conversationId ? (
        <div className="overflow-hidden rounded-2xl border border-[#E3EAEF] bg-white dark:border-slate-800 dark:bg-[#111C25]">
          <div className="flex items-center gap-2 border-b border-[#E3EAEF] px-4 py-3 dark:border-slate-800">
            <MessageSquare className="h-4 w-4 text-[#08806B]" />
            <h3 className="text-sm font-extrabold text-[#0B1B2B] dark:text-slate-100">{selectedTeam} chat</h3>
          </div>
          <div style={{ height: 'min(60dvh, 620px)', minHeight: '360px' }}>
            <MessagesHub key={conversationId} defaultConversationId={conversationId} conversationType="group" />
          </div>
        </div>
      ) : (
        <div className="rounded-2xl border border-[#E3EAEF] bg-white p-8 text-center dark:border-slate-800 dark:bg-[#111C25]">
          <MessageSquare className="mx-auto h-7 w-7 text-[#08806B]" />
          <p className="mt-2 text-sm font-bold text-[#0B1B2B] dark:text-slate-100">Select a team to open its chat</p>
        </div>
      )}
    </div>
  );
}

function MessagesContent({ mode, embedded }: { mode: MessagesView; embedded: boolean }) {
  const params = useSearchParams();
  const router = useRouter();
  const { user } = useUser();
  const firestore = useFirestore();

  const [broadcastOpen, setBroadcastOpen] = useState(false);
  const [convId, setConvId] = useState<string | undefined>(params.get('conv') || undefined);
  const [initialised, setInitialised] = useState(false);

  const memberQuery = useMemoFirebase(() => (
    firestore && user
      ? query(collection(firestore, 'club_members'), where('userId', '==', user.uid))
      : null
  ), [firestore, user]);
  const { data: memberships, isLoading: membershipsLoading } = useCollection<ClubMember>(memberQuery);
  const activeMembership = memberships?.find(membership => membership.status === 'active');
  const clubId = activeMembership?.clubId;
  const clubName = activeMembership?.clubName;

  useEffect(() => {
    if (initialised || !firestore || !user || !clubId) return;
    setInitialised(true);

    if (mode === 'group' || mode === 'direct' || params.get('conv')) return;

    const groupConvId = `club_${clubId}`;

    (async () => {
      try {
        const convRef = doc(firestore, 'conversations', groupConvId);
        const snap = await getDoc(convRef);
        if (!snap.exists()) {
          await setDoc(convRef, {
            type: 'group',
            clubId,
            clubName: clubName || '',
            participants: [user.uid],
            participantInfo: {
              [user.uid]: {
                name: user.displayName || user.email || 'Club Admin',
                role: 'club',
                photoUrl: user.photoURL || null,
              },
            },
            participantRoles: { [user.uid]: 'club' },
            lastMessage: null,
            lastMessageAt: null,
            lastSenderId: null,
            lastReadAt: {},
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
        }
        setConvId(groupConvId);
        if (!embedded) router.replace(`/club-dashboard/messages?conv=${groupConvId}`);
      } catch (err) {
        console.error('[MessagesPage] failed to init group conv:', err);
      }
    })();
  }, [initialised, firestore, user, clubId, clubName, params, router, mode, embedded]);

  const handleSent = useCallback((id: string) => {
    setConvId(id);
    if (!embedded) router.replace(`/club-dashboard/messages?conv=${id}`);
  }, [embedded, router]);

  if (mode === 'group') {
    return membershipsLoading
      ? <div className="flex min-h-40 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-[#08806B]" /></div>
      : clubId
      ? <TeamChatView clubId={clubId} clubName={clubName || 'Your club'} />
      : <p className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">No active club membership was found.</p>;
  }

  return (
    <>
      {!embedded && (
        <div className="mb-4 flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-black tracking-tight uppercase">Messages</h1>
            <p className="text-[10px] font-bold text-muted-foreground uppercase tracking-widest">
              Club group chat &amp; direct messages
            </p>
          </div>
          <Button
            onClick={() => setBroadcastOpen(true)}
            className="bg-[#00C853] hover:bg-[#00C853]/90 text-black font-black text-xs uppercase gap-2 h-10"
          >
            <Megaphone className="h-4 w-4" />
            Broadcast
          </Button>
        </div>
      )}

      <div style={{ height: `calc(100dvh - ${embedded ? 300 : 220}px)`, minHeight: embedded ? '360px' : '500px' }}>
        <MessagesHub
          defaultConversationId={mode === 'direct' ? undefined : convId}
          conversationType={mode === 'group' ? 'group' : mode === 'direct' ? 'direct' : undefined}
        />
      </div>

      {!embedded && (
        <BroadcastDialog
          open={broadcastOpen}
          onClose={() => setBroadcastOpen(false)}
          onSent={handleSent}
        />
      )}
    </>
  );
}

export default function ClubMessagesPage({
  mode = 'all',
  embedded = false,
}: {
  mode?: MessagesView;
  embedded?: boolean;
} = {}) {
  return (
    <div className="pb-6">
      <Suspense fallback={null}>
        <MessagesContent mode={mode} embedded={embedded} />
      </Suspense>
    </div>
  );
}
