FROM python:3.12-slim

WORKDIR /app

# LibreOffice headless (Office -> PDF preview for humans) + CJK fonts
# (without fonts-noto-cjk, CJK pages convert to tofu boxes). ~500MB; needed
# only when the docling extra is in EXTRAS, but installed unconditionally to
# keep the Dockerfile single-path — strip both for slim dev builds.
# Set INSTALL_OFFICE=0 (see compose.yaml slim profile) to skip them.
ARG INSTALL_OFFICE=1
RUN if [ "$INSTALL_OFFICE" = "1" ]; then \
      apt-get update && \
      apt-get install -y --no-install-recommends libreoffice-writer libreoffice-calc libreoffice-impress fonts-noto-cjk && \
      rm -rf /var/lib/apt/lists/; \
    fi

# Install core dependencies only (no C headers needed for base image)
# Additional drivers can be layered in at build time, e.g.:
#   docker build --build-arg EXTRAS="postgres,mysql,oracle" .
# `docling` rides the default set: layout/table-aware PDF/Word/PowerPoint/HTML
# extraction where pypdf returns garbled binary. It adds ~1GB to the image;
# strip it via build-arg for slim dev builds.
ARG EXTRAS="postgres,mysql,pinot,duckdb,files,web,browser,docling"

# Document understanding is ON at runtime (DOCLING_ENABLED=1) with the legacy
# extractors (pypdf/python-docx/python-pptx) as automatic fallback.
# DOCLING_OCR=1 additionally enables EasyOCR for scanned/image-only pages.
ENV DOCLING_ENABLED=1

COPY pyproject.toml .
COPY src/ src/
COPY docker/docling-prewarm/table.pdf /tmp/docling-prewarm-table.pdf

# CPU-only torch + torchvision, ahead of the package install: docling inference
# runs on CPU (no GPU in the cluster), but PyPI resolves plain `torch` /
# `torchvision` to the CUDA builds (~2GB of nvidia-* wheels). Pre-installing
# the CPU wheels first makes the `.[docling]` resolve below a no-op for both
# (torchvision only pins `torch>=x`, so it keeps the pre-installed CPU torch;
# torchvision itself must also come from the CPU index — its CUDA-compiled
# `nms` op refuses to load against a CPU torch). Guarded on the extra so slim
# dev builds without docling stay torch-free. The assert fails the build
# loudly if a CUDA torch ever slips back in via dependency resolution.
RUN if echo ",${EXTRAS}," | grep -q ",docling,"; then \
      pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu "torch" "torchvision" && \
      python -c "import torch; assert torch.version.cuda is None, 'expected CPU-only torch'"; \
    fi && \
    pip install --no-cache-dir ".[${EXTRAS}]" && \
    if echo ",${EXTRAS}," | grep -q ",docling,"; then \
      python -c "import torch, torchvision; assert torch.version.cuda is None, 'CUDA torch slipped back in via docling deps'"; \
    fi

# Headless Chromium for the `browser` extra (Plan 012): downloaded at image
# build, never at test time. `install --with-deps` pulls the system libs the
# sandbox needs from apt (python:3.12-slim ships apt). PLAYWRIGHT_BROWSERS_PATH
# keeps the browsers outside HOME (which is root-owned at runtime) in a dir
# owned by uid 1000 like the other caches. Skipped when the extra is absent.
# NOTE: host sandbox OK does not imply Pod sandbox OK (user namespaces are
# commonly restricted in containers) — re-verify the launch inside the real
# Pod at deploy; never add `--no-sandbox` here silently (plan STOP).
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN mkdir -p "$PLAYWRIGHT_BROWSERS_PATH" && chown 1000:1000 "$PLAYWRIGHT_BROWSERS_PATH" && \
    if python -c "import playwright" 2>/dev/null; then \
      python -m playwright install --with-deps chromium && \
      chown -R 1000:1000 "$PLAYWRIGHT_BROWSERS_PATH"; \
    fi

# Pre-install the DuckDB httpfs extension: at runtime the container runs as
# uid 1000 with HOME=/ (root-owned), so a first-time `INSTALL httpfs` dies
# creating /.duckdb. Baking it here (build runs as root, with network) lets
# the runtime `LOAD httpfs` with zero writes. Runtime HOME must match
# DUCKDB_HOME (see ENV below); the dir is owned by uid 1000 so the service
# user can read (and refresh) it. Skipped when the duckdb extra is absent.
ARG DUCKDB_HOME=/opt/duckdb-home
RUN mkdir -p "$DUCKDB_HOME" && chown 1000:1000 "$DUCKDB_HOME" && \
    if python -c "import duckdb" 2>/dev/null; then \
      HOME="$DUCKDB_HOME" python -c "import duckdb; duckdb.execute('INSTALL httpfs')"; \
    fi
ENV HOME=/opt/duckdb-home

# Docling model prewarm: the layout + tableformer weights (~500MB, HF hub)
# would otherwise download on the first parsed document, stalling that
# request for minutes. Bake them here (build runs as root, with network)
# into $DOCLING_CACHE, which is owned by uid 1000 so the runtime service
# user can read — and refresh — it without extra volumes. The blank page
# pulls the layout model; the table fixture pulls TableFormer (skipped for
# table-less pages, which is why one input alone is not enough). OCR stays
# off (DOCLING_OCR unset), so no EasyOCR weights are pulled. Skipped when
# the docling extra is absent.
ARG DOCLING_CACHE=/opt/docling-models
RUN mkdir -p "$DOCLING_CACHE" && chown 1000:1000 "$DOCLING_CACHE" && \
    if python -c "import docling" 2>/dev/null; then \
      HF_HUB_CACHE="$DOCLING_CACHE" HF_HOME="$DOCLING_CACHE" python -c "from pypdf import PdfWriter; import io; b = io.BytesIO(); w = PdfWriter(); w.add_blank_page(595, 842); w.write(b); from chainlake_connector.files.parse import _convert_with_docling; _convert_with_docling(b.getvalue(), filename='warmup.pdf', mime='application/pdf'); _convert_with_docling(open('/tmp/docling-prewarm-table.pdf','rb').read(), filename='table.pdf', mime='application/pdf'); print('docling prewarm ok')"; \
      chown -R 1000:1000 "$DOCLING_CACHE"; \
    fi
ENV HF_HUB_CACHE=/opt/docling-models HF_HOME=/opt/docling-models

EXPOSE 8000

CMD ["uvicorn", "chainlake_connector.main:app", "--host", "0.0.0.0", "--port", "8000"]
