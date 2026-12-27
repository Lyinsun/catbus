import { z } from 'zod'
import { definePlatform, handlers } from '../../core/registry.js'

/** dreamina OAuth 与画布 profile 分开管理（AGENTS 5.6）。 */
const { h, impl } = handlers(() => import('./web/commands.js'))

const canvas = handlers(() => import('./web/kling.js'))
const project = { name: 'project', summary: '画布项目 UUID' }
const model = { name: 'model', summary: 'models 返回的完整模型 ID' }
const node = { name: 'node', summary: '已保存的视频节点 ID' }
const submit = { name: 'submit', summary: '本次提交 UUID，重试须保持不变' }
const required = { auth: 'required' as const, options: {} }

export default definePlatform({
  id: 'jimeng',
  name: '即梦',
  aliases: ['dreamina'],
  item: '作品',
  endpoints: {
    web: {
      login: { methods: ['oauth'], default: 'oauth' },
      logout: h('serverLogout'),
      use: h('use'),
      commands: {
        'auth login': impl('full', 'authLogin', { supports: [] }),
        'auth status': impl('full', 'authStatus'),
        'kling models': canvas.impl('full', 'klingModels', {
          ...required, summary: '刷新当前画布账号的可灵视频模型', args: [], output: '{available models}',
        }),
        'kling draft': canvas.impl('full', 'klingDraft', {
          ...required, summary: '预演可灵文生视频，显式保存时只写草稿', args: [project, model, { name: 'prompt', summary: '提示词' }],
          options: { save: z.boolean().optional().describe('保存到画布，不运行') },
          confirm: (o) => o.save === true, output: '{model node_id}',
        }),
        'kling quote': canvas.impl('full', 'klingQuote', {
          ...required, summary: '查询可灵节点的积分上限', args: [project, model, node], output: '{max_credits draft_version}',
        }),
        'kling submit': canvas.impl('full', 'klingSubmit', {
          ...required, summary: '按已确认的草稿版本和积分上限提交可灵视频', args: [project, model, node, submit],
          options: {
            ceiling: z.coerce.number().int().nonnegative().describe('批准的最高积分'),
            draftVersion: z.coerce.number().int().nonnegative().describe('报价返回的草稿版本'),
          },
          confirm: true, output: '{submit_id state}',
        }),
        'kling status': canvas.impl('full', 'klingStatus', {
          ...required, summary: '查询画布提交状态', args: [project, submit], output: '{state}',
        }),
      },
    },
    app: 'planned',
    pc: 'planned',
  },
})
