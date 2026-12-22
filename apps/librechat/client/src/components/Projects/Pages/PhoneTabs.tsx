import type { ReactNode } from 'react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@librechat/client';
import { useLocalize } from '~/hooks';

/** The phone's page: the status (with what waits), every page, and the chats, one at a time. */
export default function PhoneTabs({
  status,
  pages,
  chats,
}: {
  status: ReactNode;
  pages: ReactNode;
  chats: ReactNode;
}) {
  const localize = useLocalize();
  const tabs = [
    { value: 'status', label: localize('com_ui_project_page_status'), body: status },
    { value: 'pages', label: localize('com_ui_project_pages'), body: pages },
    { value: 'chats', label: localize('com_ui_chats'), body: chats },
  ];
  return (
    <Tabs defaultValue="status" className="flex min-w-0 flex-col">
      <TabsList className="w-full justify-start">
        {tabs.map((tab) => (
          <TabsTrigger key={tab.value} value={tab.value} className="group">
            <span className="decoration-2 underline-offset-8 group-data-[state=active]:underline">
              {tab.label}
            </span>
          </TabsTrigger>
        ))}
      </TabsList>
      {tabs.map((tab) => (
        <TabsContent key={tab.value} value={tab.value} className="mt-3">
          {tab.body}
        </TabsContent>
      ))}
    </Tabs>
  );
}
