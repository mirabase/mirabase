{{- define "mirabase.name" -}}
{{- .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "mirabase.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "mirabase.labels" -}}
app.kubernetes.io/name: {{ include "mirabase.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end -}}

{{- define "mirabase.selector" -}}
app.kubernetes.io/name: {{ include "mirabase.name" .root }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{- define "mirabase.image" -}}
{{- printf "%s:%s" .Values.image.repository (default .Chart.AppVersion .Values.image.tag) -}}
{{- end -}}

{{- define "mirabase.secretName" -}}
{{- if .Values.secret.existingSecret -}}
{{- .Values.secret.existingSecret -}}
{{- else -}}
{{- printf "%s-env" (include "mirabase.fullname" .) -}}
{{- end -}}
{{- end -}}

{{- define "mirabase.migrationSecretName" -}}
{{- if .Values.migrationSecret.existingSecret -}}
{{- .Values.migrationSecret.existingSecret -}}
{{- else -}}
{{- printf "%s-migration" (include "mirabase.fullname" .) -}}
{{- end -}}
{{- end -}}

{{- define "mirabase.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "mirabase.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/*
The key that encrypts the signing secrets of webhooks, without which webhooks are off; empty when the chart adds none.
It is derived from MIRABASE_OBJECT_STORE_KEY_SECRET, which an install keeps for the life of its data, so every render
gives the same key and nothing has to be stored to keep it. 43 characters: the length of 32 bytes in base64. None is
added when the operator names MIRABASE_DEVELOPER_WEBHOOK_SECRET_KEY, even with an empty value (webhooks stay off), or
when the runtime Secret cannot be read, as in a render without a cluster (`helm template`, Argo CD).
*/}}
{{- define "mirabase.webhookKey" -}}
{{- $name := "MIRABASE_DEVELOPER_WEBHOOK_SECRET_KEY" -}}
{{- $source := "" -}}
{{- $named := hasKey .Values.config $name -}}
{{- range .Values.extraEnv }}{{- if eq (toString .name) $name }}{{- $named = true }}{{- end }}{{- end -}}
{{- if .Values.secret.existingSecret -}}
{{- $data := (lookup "v1" "Secret" .Release.Namespace .Values.secret.existingSecret).data | default dict -}}
{{- if hasKey $data $name }}{{- $named = true }}{{- end -}}
{{- $source = get $data "MIRABASE_OBJECT_STORE_KEY_SECRET" | b64dec -}}
{{- else -}}
{{- $values := .Values.secret.values | default dict -}}
{{- if hasKey $values $name }}{{- $named = true }}{{- end -}}
{{- $source = get $values "MIRABASE_OBJECT_STORE_KEY_SECRET" | toString -}}
{{- end -}}
{{- if and $source (not $named) -}}
{{- printf "mirabase webhook signing secrets v1:%s" $source | sha256sum | trunc 43 -}}
{{- end -}}
{{- end -}}

{{/* Environment of the API and worker containers: configuration and the runtime Secret, never the migration Secret. */}}
{{- define "mirabase.envFrom" -}}
- configMapRef:
    name: {{ include "mirabase.fullname" . }}-config
{{- if include "mirabase.webhookKey" . }}
# Before the runtime Secret: of two sources with the same key, the later one wins.
- secretRef:
    name: {{ include "mirabase.fullname" . }}-webhook-key
{{- end }}
- secretRef:
    name: {{ include "mirabase.secretName" . }}
{{- end -}}

{{/* Pod annotations that roll the pods when the configuration or a chart-created runtime Secret changes. */}}
{{- define "mirabase.checksums" -}}
checksum/config: {{ include (print .Template.BasePath "/configmap.yaml") . | sha256sum }}
{{- if not .Values.secret.existingSecret }}
checksum/secret: {{ include (print .Template.BasePath "/secret.yaml") . | sha256sum }}
{{- end }}
{{- with include "mirabase.webhookKey" . }}
checksum/webhook-key: {{ sha256sum . }}
{{- end }}
{{- end -}}

{{/* API probes. A slow parse can hold the event loop for a moment, so each probe waits 5 seconds. */}}
{{- define "mirabase.probes" -}}
readinessProbe:
  httpGet: { path: /ready, port: http }
  periodSeconds: 5
  timeoutSeconds: 5
  failureThreshold: 3
{{ include "mirabase.livenessProbes" . }}
{{- end -}}

{{/* Workers take no traffic, so they have no readiness probe: only liveness and startup. */}}
{{- define "mirabase.livenessProbes" -}}
livenessProbe:
  httpGet: { path: /health, port: http }
  periodSeconds: 10
  timeoutSeconds: 5
  failureThreshold: 6
startupProbe:
  httpGet: { path: /health, port: http }
  periodSeconds: 2
  timeoutSeconds: 5
  failureThreshold: 60
{{- end -}}

{{/* /var/lib/mirabase: scratch space, or the shared claim when storage.persistence is enabled. */}}
{{- define "mirabase.storageVolume" -}}
{{- if .Values.storage.persistence.enabled -}}
persistentVolumeClaim:
  claimName: {{ default (printf "%s-storage" (include "mirabase.fullname" .)) .Values.storage.persistence.existingClaim }}
{{- else -}}
emptyDir: { sizeLimit: {{ .Values.storage.sizeLimit }} }
{{- end -}}
{{- end -}}
