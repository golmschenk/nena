FROM python:3.13-slim

WORKDIR /workspace
RUN --mount=type=bind,target=/build pip install --no-cache-dir --find-links=/build -r /build/requirements.txt
COPY container_script.py .
CMD ["python", "./container_script.py"]
