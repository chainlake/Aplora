# Build-time fixture: a one-page PDF with a ruled table, used ONLY by the
# Dockerfile docling prewarm step. Converting a table document forces the
# TableFormer weights to download at build time — a blank page (the other
# prewarm input) only pulls the layout model, leaving the first real table
# document to stall for minutes on a runtime download.
