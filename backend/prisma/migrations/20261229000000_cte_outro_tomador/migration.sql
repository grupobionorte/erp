-- Tomador "Outros" do CT-e (toma4): quem paga o frete não é remetente,
-- expedidor, recebedor nem destinatário — por exemplo, a própria empresa do
-- grupo que contratou o transporte. A SEFAZ recebe os dados completos dele.
ALTER TABLE "documentos_fiscais" ADD COLUMN "outro_tomador_id" INTEGER;
ALTER TABLE "documentos_fiscais" ADD CONSTRAINT "documentos_fiscais_outro_tomador_id_fkey"
  FOREIGN KEY ("outro_tomador_id") REFERENCES "pessoas"("id") ON DELETE SET NULL ON UPDATE CASCADE;
