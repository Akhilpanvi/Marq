import { requirePage } from '@/lib/auth'
import { PageHeader } from '@/components/ui'
import { AssistantChat } from '@/components/assistant-chat'

export const metadata = { title: 'AI Assistant' }

export default async function AssistantPage() {
  await requirePage('applications.edit')
  return (
    <>
      <PageHeader title="AI Assistant" description="Tell MARQ a small job in plain words. It shows exactly what will change, and nothing happens until you tap Do it. Every change is in the Audit Log." />
      <AssistantChat />
    </>
  )
}
