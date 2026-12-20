import { z } from 'zod'
import { DOWNLOAD } from '../../core/options.js'
import { definePlatform, handlers } from '../../core/registry.js'

/**
 * 即梦：主要封装官方 CLI dreamina 的登录态（AGENTS 5.6），图片、视频生成直接用 dreamina。
 * dreamina 没有的 3D 生成走网页版接口（`model` 命令，AGENTS 4.7），用 `--scope web` 导入的网页登录态。
 */
const { h, impl } = handlers(() => import('./web/commands.js'))

const VIEW = z.array(z.string()).optional().describe('依次对应每张图的视角：front、back、left、right、top、bottom，可用逗号分隔；默认按这个顺序')
const TASK = [{ name: 'task', summary: '3D 任务：model create 输出的 id 或 submit_id' }]

export default definePlatform({
  id: 'jimeng',
  name: '即梦',
  aliases: ['dreamina'],
  item: '作品',
  endpoints: {
    web: {
      login: { methods: ['oauth', 'cookie'], default: 'oauth', scopes: ['web'] },
      logout: h('serverLogout'),
      use: h('use'),
      commands: {
        'auth login': impl('full', 'authLogin', { supports: ['cookie'] }),
        'auth status': impl('full', 'authStatus'),
        'model create': impl('full', 'modelCreate', {
          summary: '图生 3D：上传 1~6 张同一主体的多视角图，提交生成（默认 Seed3D 3.0）',
          note: '用即梦网页版登录态（auth login --method cookie --scope web），会消耗积分；--wait 等到生成完，再给 --dir 时下载；--preview 只校验并打印请求',
          args: [],
          options: {
            image: z.array(z.string()).optional().describe('参考图（本地 PNG / JPG / WebP），可重复，1~6 张'),
            view: VIEW,
            prompt: z.string().optional().describe('补充描述（模型支持时）'),
            model: z.string().optional().describe('3D 模型，默认 seed3d_3_0，取值见 model options'),
            geometry: z.string().optional().describe('几何精度，取值见 model options，默认用模型的默认值'),
            texture: z.string().optional().describe('贴图质量，取值见 model options'),
            material: z.string().optional().describe('材质，取值见 model options'),
            format: z.string().optional().describe('输出格式，例如 glb、obj、fbx，默认 glb'),
            wait: z.boolean().optional().describe('等到生成完成再返回'),
            timeout: z.number().int().positive().optional().describe('--wait 最多等多少秒，默认 1800'),
            dir: DOWNLOAD.dir,
            overwrite: DOWNLOAD.overwrite,
            preview: z.boolean().optional().describe('只读模型目录校验参数，打印将要提交的请求，不上传、不提交、不扣积分'),
          },
          auth: 'required',
          output: 'Model3D',
        }),
        'model options': impl('full', 'modelOptions', {
          summary: '可用的 3D 模型和图生 3D 的参数取值',
          args: [],
          auth: 'required',
          output: '{key name default modes}[]',
        }),
        'model get': impl('full', 'modelGet', {
          summary: '查询 3D 任务的状态和结果',
          args: TASK,
          auth: 'required',
          output: 'Model3D',
        }),
        'model download': impl('full', 'modelDownload', {
          summary: '下载生成的 3D 模型文件',
          args: TASK,
          options: { dir: DOWNLOAD.dir, overwrite: DOWNLOAD.overwrite },
          auth: 'required',
          output: 'File[]',
        }),
      },
    },
    app: 'planned',
    pc: 'planned',
  },
})
