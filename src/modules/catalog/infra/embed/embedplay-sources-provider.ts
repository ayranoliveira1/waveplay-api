import { Injectable, Logger } from '@nestjs/common'
import axios, { type AxiosInstance } from 'axios'
import type { Browser } from 'puppeteer'
import puppeteer from 'puppeteer-extra'
import StealthPlugin from 'puppeteer-extra-plugin-stealth'
import { ProxyAgent } from 'proxy-agent'
import { z } from 'zod'

import { EnvService } from '../../../../shared/env/env.service'
import {
  EmbedSourcesProviderPort,
  type EmbedAudio,
  type EmbedSource,
  type EmbedSourcesResult,
} from '../../domain/ports/embed-sources-provider.port'
import {
  findEpisodeContentId,
  hasMovieTabs,
  hasSeasonBlocks,
  isHttpUrl,
  isVidsrc,
  parseMovieItems,
  refusesSandbox,
  serverOf,
  toDirectUrl,
} from './embed-html'

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'

const PAGE_REFERER = 'https://embedplayapi.top/'

// Título inexistente no embed redireciona para cá; FlareSolverr e Puppeteer seguem o redirect e recebem 200
const NOT_FOUND_PATH = '/404.php'

// O embed continua listando vídeos do ABYS removidos por DMCA; a página do player mostra só o aviso
const ABYSS_HOST = 'player.abyssplayer.com'
const TAKEN_DOWN_MARK = 'Take down by DMCA'

puppeteer.use(StealthPlugin())

const optionsResponseSchema = z.object({
  data: z.object({
    options: z.array(
      z.object({
        type: z.coerce.string(),
        url: z.string(),
        server: z.string().nullish(),
      }),
    ),
  }),
})

const playerResponseSchema = z.object({
  data: z.object({ video_url: z.string().refine(isHttpUrl) }),
})

function toSource(audio: EmbedAudio, label: string, url: string): EmbedSource {
  const directUrl = toDirectUrl(url)
  return {
    audio,
    server: serverOf(label),
    label,
    url: directUrl,
    sandbox: !refusesSandbox(directUrl),
    reportsTime: isVidsrc(directUrl),
  }
}

function dubbedFirst(sources: EmbedSource[]): EmbedSource[] {
  return [
    ...sources.filter((source) => source.audio === 'dublado'),
    ...sources.filter((source) => source.audio === 'legendado'),
  ]
}

@Injectable()
export class EmbedplaySourcesProvider extends EmbedSourcesProviderPort {
  private readonly logger = new Logger(EmbedplaySourcesProvider.name)
  private readonly api: AxiosInstance
  private readonly baseUrl: string
  private readonly proxy: URL | null
  private readonly flaresolverrUrl: string | null
  private browser: Browser | null = null
  // O cf_clearance do FlareSolverr só vale com o mesmo IP e User-Agent, por isso os dois viajam juntos
  private cloudflareHeaders: Record<string, string> = {}
  // O embed troca de domínio por redirect (embedplay.vip → embedplay.site) e o cf_clearance só vale no destino
  private embedOrigin: string

  constructor(private env: EnvService) {
    super()
    this.baseUrl = this.env.get('EMBED_SOURCES_BASE_URL')
    this.embedOrigin = this.baseUrl
    const proxyUrl = this.env.get('PROXY_URL')
    this.proxy = proxyUrl ? new URL(proxyUrl) : null
    const flaresolverrUrl = this.env.get('FLARESOLVERR_URL')
    this.flaresolverrUrl = flaresolverrUrl || null
    this.logger.log(`FLARESOLVERR_URL: ${this.flaresolverrUrl || 'NOT SET'}`)
    const agent = proxyUrl
      ? new ProxyAgent({ getProxyForUrl: () => proxyUrl })
      : undefined
    this.api = axios.create({
      baseURL: this.baseUrl,
      timeout: 8000,
      maxRedirects: 0,
      headers: { 'User-Agent': USER_AGENT },
      validateStatus: (status) => status === 200,
      httpAgent: agent,
      httpsAgent: agent,
      proxy: agent ? false : undefined,
    })
    this.initBrowser()
  }

  private async initBrowser() {
    try {
      this.browser = await puppeteer.launch({
        headless: true,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          ...(this.proxy
            ? [`--proxy-server=${this.proxy.protocol}//${this.proxy.host}`]
            : []),
        ],
      })
    } catch {
      this.logger.warn(
        'Puppeteer initialization failed, will use axios fallback',
      )
    }
  }

  private async resolveWithFlareSolverr(path: string): Promise<string | null> {
    if (!this.flaresolverrUrl) {
      throw new Error('FlareSolverr não configurado')
    }

    const url = `${this.baseUrl}${path}`
    const response = await axios.post(
      `${this.flaresolverrUrl}/v1`,
      {
        cmd: 'request.get',
        url,
        maxTimeout: 60000,
      },
      {
        headers: { 'Content-Type': 'application/json' },
        timeout: 70000,
      },
    )

    const solution = response.data.solution
    if (!solution) {
      throw new Error('FlareSolverr não retornou solução')
    }

    if (solution.status !== 200) {
      throw new Error(`FlareSolverr retornou status ${solution.status}`)
    }

    if (!solution.response || typeof solution.response !== 'string') {
      throw new Error('FlareSolverr não retornou HTML válido')
    }

    this.cloudflareHeaders = {
      Cookie: (solution.cookies ?? [])
        .map((c: { name: string; value: string }) => `${c.name}=${c.value}`)
        .join('; '),
      'User-Agent': solution.userAgent ?? USER_AGENT,
    }
    this.embedOrigin = new URL(solution.url).origin

    if (new URL(solution.url).pathname === NOT_FOUND_PATH) return null
    return solution.response
  }

  private async getPageWithBrowser(path: string): Promise<string | null> {
    if (!this.browser) {
      throw new Error('Browser not available')
    }
    const page = await this.browser.newPage()
    await page.setViewport({ width: 1920, height: 1080 })
    await page.setUserAgent(USER_AGENT)
    await page.setExtraHTTPHeaders({ Referer: PAGE_REFERER })
    if (this.proxy?.username) {
      await page.authenticate({
        username: decodeURIComponent(this.proxy.username),
        password: decodeURIComponent(this.proxy.password),
      })
    }
    try {
      const url = `${this.baseUrl}${path}`
      const response = await page.goto(url, {
        waitUntil: 'networkidle0',
      })
      // O desafio do Cloudflare responde 403 com HTML, que não pode virar "página sem fontes"
      if (!response?.ok()) {
        throw new Error(`Embed respondeu ${response?.status()} em ${path}`)
      }
      if (new URL(response.url()).pathname === NOT_FOUND_PATH) return null
      const html = await page.content()
      return html
    } finally {
      await page.close()
    }
  }

  // null: o título não existe no embed
  private async fetchPage(path: string): Promise<string | null> {
    try {
      return this.flaresolverrUrl
        ? await this.resolveWithFlareSolverr(path)
        : await this.getPageWithBrowser(path)
    } catch {
      return this.getPage(path)
    }
  }

  async getMovieSources(tmdbId: number): Promise<EmbedSourcesResult> {
    try {
      const pagePath = `/filme/${tmdbId}`
      const html = await this.fetchPage(pagePath)
      if (html === null) return { sources: [], complete: true }
      if (!hasMovieTabs(html)) {
        this.logger.warn(
          `Filme ${tmdbId}: página do embed sem as abas de fontes (layout mudou?)`,
        )
        return { sources: [], complete: false }
      }

      const items = parseMovieItems(html)

      const sources = await Promise.all(
        items.map(async (item) => {
          const url =
            item.url ??
            (item.videoId ? await this.getPlayer(pagePath, item.videoId) : null)
          return url ? toSource(item.audio, item.label, url) : null
        }),
      )

      const resolved = sources.filter((source) => source !== null)

      return {
        sources: dubbedFirst(await this.withoutTakenDown(resolved)),
        complete: resolved.length === items.length,
      }
    } catch (error) {
      this.logger.warn(`Fontes do filme ${tmdbId} indisponíveis: ${error}`)
      return { sources: [], complete: false }
    }
  }

  async getEpisodeSources(
    tmdbId: number,
    season: number,
    episode: number,
  ): Promise<EmbedSourcesResult> {
    try {
      const pagePath = `/serie/${tmdbId}/${season}/${episode}`
      const html = await this.fetchPage(pagePath)
      if (html === null) return { sources: [], complete: true }
      if (!hasSeasonBlocks(html)) {
        this.logger.warn(
          `Série ${tmdbId}: página do embed sem as temporadas (layout mudou?)`,
        )
        return { sources: [], complete: false }
      }

      const contentId = findEpisodeContentId(html, season, episode)
      if (!contentId) return { sources: [], complete: true }

      const options = optionsResponseSchema
        .parse(
          await this.postApi(pagePath, {
            action: 'getOptions',
            contentid: contentId,
          }),
        )
        .data.options.filter((option) => isHttpUrl(option.url))
      if (options.length === 0) return { sources: [], complete: true }

      const counters: Record<EmbedAudio, number> = { dublado: 0, legendado: 0 }
      const sources = options.map((option) => {
        const audio: EmbedAudio = option.type === '1' ? 'dublado' : 'legendado'
        const n = ++counters[audio]
        const label = option.server
          ? `Opção ${n} (${option.server})`
          : `Opção ${n}`
        return toSource(audio, label, option.url)
      })

      sources.push(
        toSource(
          'legendado',
          'Legendado (EUA)',
          `https://vidsrc.sh/embed/tv?tmdb=${tmdbId}&season=${season}&episode=${episode}&ds_lang=pt&autoplay=1`,
        ),
      )

      return {
        sources: dubbedFirst(await this.withoutTakenDown(sources)),
        complete: true,
      }
    } catch (error) {
      this.logger.warn(
        `Fontes do episódio ${tmdbId} T${season}E${episode} indisponíveis: ${error}`,
      )
      return { sources: [], complete: false }
    }
  }

  private async withoutTakenDown(
    sources: EmbedSource[],
  ): Promise<EmbedSource[]> {
    const takenDown = await Promise.all(
      sources.map((source) => this.isTakenDown(source.url)),
    )
    return sources.filter((_, i) => !takenDown[i])
  }

  // Na dúvida a fonte fica: só sai quando o ABYS confirma a remoção
  private async isTakenDown(url: string): Promise<boolean> {
    try {
      if (new URL(url).hostname !== ABYSS_HOST) return false
      const { data } = await this.api.get<string>(url, {
        responseType: 'text',
      })
      return typeof data === 'string' && data.includes(TAKEN_DOWN_MARK)
    } catch {
      return false
    }
  }

  private async getPage(path: string): Promise<string> {
    const { data } = await this.api.get<string>(path, {
      headers: { Referer: PAGE_REFERER },
      responseType: 'text',
    })
    if (typeof data !== 'string') throw new Error(`HTML inesperado em ${path}`)
    return data
  }

  private async postApi(
    pagePath: string,
    params: Record<string, string>,
  ): Promise<unknown> {
    const { data } = await this.api.post(
      `${this.embedOrigin}/api`,
      new URLSearchParams(params),
      {
        headers: {
          ...this.cloudflareHeaders,
          Referer: `${this.embedOrigin}${pagePath}`,
          'X-Requested-With': 'XMLHttpRequest',
        },
      },
    )
    return data
  }

  private async getPlayer(
    pagePath: string,
    videoId: string,
  ): Promise<string | null> {
    try {
      const data = await this.postApi(pagePath, {
        action: 'getPlayer',
        video_id: videoId,
      })
      return playerResponseSchema.parse(data).data.video_url
    } catch (error) {
      this.logger.warn(`Player ${videoId} indisponível: ${error}`)
      return null
    }
  }
}
