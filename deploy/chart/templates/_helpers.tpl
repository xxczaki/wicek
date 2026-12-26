{{/*
Expand the name of the chart.
*/}}
{{- define "wicek.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
*/}}
{{- define "wicek.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Create chart name and version as used by the chart label.
*/}}
{{- define "wicek.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "wicek.labels" -}}
helm.sh/chart: {{ include "wicek.chart" . }}
{{ include "wicek.selectorLabels" . }}
{{- with .Values.image.tag | default .Chart.AppVersion }}
app.kubernetes.io/version: {{ . | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Selector labels
*/}}
{{- define "wicek.selectorLabels" -}}
app.kubernetes.io/name: {{ include "wicek.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
Create the name of the service account to use
*/}}
{{- define "wicek.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "wicek.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/*
Readers as the agent sees them: name, description, and in-cluster URL
*/}}
{{- define "wicek.readers" -}}
{{- $readers := list }}
{{- range .Values.readers }}
{{- $host := printf "%s-reader-%s.%s.svc.cluster.local" (include "wicek.fullname" $) .name $.Release.Namespace }}
{{- $readers = append $readers (dict "name" .name "description" .description "host" $host "url" (printf "http://%s:8080" $host) "shareAnswers" (.shareAnswers | default false)) }}
{{- end }}
{{- toJson $readers }}
{{- end }}

{{/*
Port of the OTLP telemetry endpoint
*/}}
{{- define "wicek.telemetryPort" -}}
{{- $url := urlParse .Values.telemetry.endpoint }}
{{- $parts := splitList ":" $url.host }}
{{- if gt (len $parts) 1 }}{{ last $parts }}{{ else if eq $url.scheme "https" }}443{{ else }}80{{ end }}
{{- end }}

{{/*
Short commit SHA of the deployed image, shown as the Wicek version
*/}}
{{- define "wicek.version" -}}
{{- .Values.image.tag | default .Chart.AppVersion | trunc 7 }}
{{- end }}

{{/*
Name of the account browser pod's resources
*/}}
{{- define "wicek.browserName" -}}
{{- printf "%s-account-browser" (include "wicek.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Account browser pod selector labels, kept apart from the agent pod's selector
*/}}
{{- define "wicek.browserSelectorLabels" -}}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: account-browser
{{- end }}

{{/*
In-cluster host of the account browser pod's Service
*/}}
{{- define "wicek.browserHost" -}}
{{- printf "%s.%s.svc.cluster.local" (include "wicek.browserName" .) .Release.Namespace }}
{{- end }}
