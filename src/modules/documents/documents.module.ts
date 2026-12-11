import { Module } from '@nestjs/common';
import { DocumentRenderClient } from '../../infrastructure/render/document-render.client';
import { DocumentsController } from './documents.controller';
import { ReceivablesDocumentsService } from './receivables-documents.service';

/** Receivables' printed documents, drawn by document-render-service (0.2.0 D2-48). */
@Module({
  controllers: [DocumentsController],
  providers: [ReceivablesDocumentsService, DocumentRenderClient],
})
export class DocumentsModule {}
