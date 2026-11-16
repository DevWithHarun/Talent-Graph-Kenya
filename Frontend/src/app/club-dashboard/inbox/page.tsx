'use client';

import { useState } from 'react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Button } from '@/components/ui/button';
import { ClipboardCheck, Megaphone, MessageSquare, Users } from 'lucide-react';
import MemberRequestsPage from '@/app/club-dashboard/requests/page';
import ClubMessagesPage from '@/app/club-dashboard/messages/page';
import NotificationsPage from '@/app/club-dashboard/notifications/page';
import { BroadcastDialog } from '@/components/messaging/broadcast-dialog';

type InboxTab = 'requests' | 'team' | 'direct' | 'announcements';

function getInitialTab(): InboxTab {
  if (typeof window === 'undefined') return 'requests';
  const tab = new URLSearchParams(window.location.search).get('tab');
  return tab === 'team' || tab === 'direct' || tab === 'announcements' ? tab : 'requests';
}

export default function ClubInboxPage() {
  const [activeTab, setActiveTab] = useState<InboxTab>(getInitialTab);
  const [announcementOpen, setAnnouncementOpen] = useState(false);

  const handleTabChange = (value: string) => {
    const nextTab = value as InboxTab;
    setActiveTab(nextTab);
    const url = new URL(window.location.href);
    url.searchParams.set('tab', nextTab);
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}`);
  };

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-xl font-extrabold tracking-tight text-[#0B1B2B] dark:text-slate-100">Inbox</h2>
        <p className="mt-1 text-xs text-[#5B6B7A] dark:text-slate-400">
          Requests, team chat, direct messages, and club announcements.
        </p>
      </div>

      <Tabs value={activeTab} onValueChange={handleTabChange}>
        <TabsList className="grid h-auto w-full grid-cols-4 rounded-xl border border-[#E3EAEF] bg-white p-1 dark:border-slate-800 dark:bg-[#111C25]">
          <TabsTrigger value="requests" className="gap-1 px-1.5 py-2 text-[10px] font-bold sm:gap-2 sm:px-3 sm:text-xs">
            <ClipboardCheck className="h-3.5 w-3.5 shrink-0" />
            Requests
          </TabsTrigger>
          <TabsTrigger value="team" className="gap-1 px-1.5 py-2 text-[10px] font-bold sm:gap-2 sm:px-3 sm:text-xs">
            <Users className="h-3.5 w-3.5 shrink-0" />
            Team chat
          </TabsTrigger>
          <TabsTrigger value="direct" className="gap-1 px-1.5 py-2 text-[10px] font-bold sm:gap-2 sm:px-3 sm:text-xs">
            <MessageSquare className="h-3.5 w-3.5 shrink-0" />
            Direct
          </TabsTrigger>
          <TabsTrigger value="announcements" className="gap-1 px-1.5 py-2 text-[10px] font-bold sm:gap-2 sm:px-3 sm:text-xs">
            <Megaphone className="h-3.5 w-3.5 shrink-0" />
            <span className="hidden sm:inline">Announcements</span>
            <span className="sm:hidden">News</span>
          </TabsTrigger>
        </TabsList>

        <TabsContent value="requests" className="mt-4">
          <MemberRequestsPage embedded />
        </TabsContent>
        <TabsContent value="team" className="mt-4">
          <ClubMessagesPage key="team-chat" mode="group" embedded />
        </TabsContent>
        <TabsContent value="direct" className="mt-4">
          <ClubMessagesPage key="direct-messages" mode="direct" embedded />
        </TabsContent>
        <TabsContent value="announcements" className="mt-4 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-extrabold text-[#0B1B2B] dark:text-slate-100">Club announcements</h3>
              <p className="text-xs text-[#5B6B7A] dark:text-slate-400">Share updates with your club members.</p>
            </div>
            <Button
              onClick={() => setAnnouncementOpen(true)}
              className="shrink-0 gap-2 rounded-xl bg-[#00B38F] font-extrabold text-[#032B23] hover:bg-[#00A17F]"
            >
              <Megaphone className="h-4 w-4" />
              <span className="hidden sm:inline">New announcement</span>
              <span className="sm:hidden">New</span>
            </Button>
          </div>
          <NotificationsPage embedded />
          <BroadcastDialog
            open={announcementOpen}
            onClose={() => setAnnouncementOpen(false)}
            onSent={() => setAnnouncementOpen(false)}
          />
        </TabsContent>
      </Tabs>
    </div>
  );
}
