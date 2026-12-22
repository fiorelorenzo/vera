import type { ReactNode } from 'react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@librechat/client';
import { useLocalize } from '~/hooks';

/** The phone's page: the status (with what waits), every page, the open work and the chats, one at a time. */
export default function PhoneTabs({
  status,
  pages,
  work,
  chats,
}: {
  status: ReactNode;
  pages: ReactNode;
  work: ReactNode;
  chats: ReactNode;
}) {
  const localize = useLocalize();
  const tabs = [
    { value: 'status', label: localize('com_ui_project_page_status'), body: status },
    { value: 'pages', label: localize('com_ui_project_pages'), body: pages },
    { value: 'work', label: localize('com_ui_project_page_work'), body: work },
    { value: 'chats', label: localize('com_ui_chats'), body: chats },
  ];
  return (
    <Tabs defaultValue="status" className="flex min-w-0 flex-col">
      <TabsList className="grid w-full grid-cols-4">
        {tabs.map((tab) => (
          <TabsTrigger key={tab.value} value={tab.value} className="group min-w-0">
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
