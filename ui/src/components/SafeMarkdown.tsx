import { Box } from '@mantine/core'
import Markdown from 'react-markdown'
import rehypeSanitize from 'rehype-sanitize'
import remarkGfm from 'remark-gfm'

export function SafeMarkdown({ content }: { content: string }) {
  return (
    <Box>
      <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeSanitize]} skipHtml>
        {content}
      </Markdown>
    </Box>
  )
}
