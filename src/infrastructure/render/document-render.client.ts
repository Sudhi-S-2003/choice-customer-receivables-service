import { HttpException, HttpStatus, Injectable, InternalServerErrorException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createPublicKey, KeyObject } from 'crypto';
import { FastifyReply } from 'fastify';
import * as jwt from 'jsonwebtoken';
import { SERVICE_METADATA } from '../../common/constants/service.constant';
import { JWT_ALGORITHM, keyId, readPrivateKey, SERVICE_TOKEN, TOKEN_USE } from '../../common/utils/jwt-keys.util';

/**
 * The client of document-render-service (0.2.0 D2-48): the same file in the five owners of printed documents (compliance,
 * receivables, inventory, procurement, logistics). This service checks the person (signed in, permitted, the document's
 * company and any narrower scope) and freezes the document's data; the render service only draws it, with this service's
 * own service token (SERVICE_JWT_PRIVATE_KEY, its own pair) naming the one company. The bytes reach the person through this
 * service's route alone (sendRenderedPdf), never kept in a browser or proxy cache.
 *   DOCUMENT_RENDER_URL         inside the cluster (default http://document-render-service:4013)
 *   DOCUMENT_RENDER_TIMEOUT_MS  default 40000 (the render service gives up at 30 s, plus its queue)
 */

export interface RenderedDocument {
  pdf: Buffer;
  fileName: string;
  pages: number;
}

export interface DocumentRenderRequest {
  companyId: string;
  /** The document's own id here */
  docId: string;
  /** What makes its content new (its updatedAt, or the settings version and its status) */
  version: string;
  /** One copy's label, or several copies in one PDF */
  copyLabel?: string | null;
  copies?: string[];
  /**
   * The document is final, not a draft: the render service keeps this very file for good and prints a check code on it (0.3.0
   * part D). Changed data later is one more file
   */
  final: boolean;
  data: unknown;
}

const TOKEN_SECONDS = 60;

@Injectable()
export class DocumentRenderClient {
  private readonly logger = new Logger(DocumentRenderClient.name);
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private signingKey: KeyObject | null | undefined;

  constructor(config: ConfigService) {
    this.baseUrl = (config.get<string>('DOCUMENT_RENDER_URL') ?? 'http://document-render-service:4013').replace(/\/+$/, '');
    this.timeoutMs = Number(config.get<string>('DOCUMENT_RENDER_TIMEOUT_MS', '40000'));
  }

  private token(companyId: string): string {
    this.signingKey ??= readPrivateKey('SERVICE_JWT_PRIVATE_KEY');
    if (!this.signingKey) {
      throw new ServiceUnavailableException({ error: 'RENDER_UNAVAILABLE', message: 'Documents cannot be printed: this service has no service token key (SERVICE_JWT_PRIVATE_KEY).' });
    }
    return jwt.sign({ token_use: TOKEN_USE.SERVICE, companies: [companyId] }, this.signingKey, {
      subject: `svc:${SERVICE_METADATA.name}`,
      audience: SERVICE_TOKEN.audience,
      expiresIn: TOKEN_SECONDS,
      algorithm: JWT_ALGORITHM,
      keyid: keyId(createPublicKey(this.signingKey)),
    });
  }

  async render(docType: string, req: DocumentRenderRequest): Promise<RenderedDocument> {
    const body = { companyId: req.companyId, docId: req.docId, version: req.version, final: req.final, data: req.data, ...(req.copies?.length ? { copies: req.copies } : req.copyLabel ? { copyLabel: req.copyLabel } : {}) };
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/render/${encodeURIComponent(docType)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token(req.companyId)}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err: any) {
      if (err instanceof HttpException) throw err;
      this.logger.warn(`The render service did not answer for ${docType} ${req.docId}: ${err?.name ?? err}`);
      throw new ServiceUnavailableException({ error: 'RENDER_UNAVAILABLE', message: 'The document could not be printed just now; try again in a moment.' });
    }
    if (response.ok) {
      const name = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') ?? '')?.[1] ?? `${docType}.pdf`;
      return { pdf: Buffer.from(await response.arrayBuffer()), fileName: name, pages: Number(response.headers.get('x-render-pages') ?? 0) };
    }
    const text = (await response.text().catch(() => '')).slice(0, 500);
    if (response.status === 422 || response.status === 400) {
      // Our own data did not fit the template: a fault here, never the person's
      this.logger.error(`The render service refused ${docType} ${req.docId} (${response.status}): ${text}`);
      throw new InternalServerErrorException({ error: 'RENDER_REFUSED', message: 'The document could not be printed: its data does not fit the print. Tell the administrator.' });
    }
    this.logger.warn(`The render service answered ${response.status} for ${docType} ${req.docId}`);
    throw new HttpException({ error: 'RENDER_UNAVAILABLE', message: 'The document could not be printed just now; try again in a moment.' }, HttpStatus.SERVICE_UNAVAILABLE);
  }
}

/**
 * A rendered PDF to the person who asked for it: never kept by a browser or proxy (private, no-store), never sniffed as
 * anything but a PDF, and a file name of letters, digits, dash and dot only.
 */
export function sendRenderedPdf(reply: FastifyReply, doc: RenderedDocument, download: boolean): void {
  const name = doc.fileName.replace(/[^A-Za-z0-9.-]+/g, '-').slice(0, 100) || 'document.pdf';
  reply
    .header('Content-Type', 'application/pdf')
    .header('Cache-Control', 'private, no-store')
    .header('X-Content-Type-Options', 'nosniff')
    .header('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${name}"`)
    .header('Content-Length', doc.pdf.length)
    .send(doc.pdf);
}
