package plugins

import (
	"context"
	"net/http"
	"os"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/pkg/billingexpr"
	"github.com/QuantumNous/new-api/pkg/jsplugin"
	"github.com/QuantumNous/new-api/pluginkit"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const chanjingBaseURL = "https://open-api.chanjing.cc"

func registerChanjing(t *testing.T) (*jsplugin.LoadedPlugin, *jsplugin.RoutingGeneration) {
	t.Helper()
	source, err := os.ReadFile("transapi/chanjing/plugin.js")
	require.NoError(t, err)
	registry := jsplugin.NewRegistry()
	plugin, err := registry.Register(string(source), jsplugin.Options{Key: "chanjing"})
	require.NoError(t, err)
	return plugin, registry.Generation()
}

func TestChanjingCredentialExchange(t *testing.T) {
	plugin, _ := registerChanjing(t)
	step, err := plugin.CallLogin(t.Context(), chanjingBaseURL, pluginkit.LoginContext{}, nil, nil)
	require.NoError(t, err)
	require.Equal(t, "fields", step.Type)
	require.Len(t, step.Fields, 2)
	assert.Equal(t, "password", step.Fields[1].Type)

	input := map[string]any{"fields": map[string]string{"app_id": "sample-app", "secret_key": "sample-secret"}}
	expiry := time.Now().Add(time.Hour).Unix()
	grant := func(ctx context.Context, status int, code int, expires int64) context.Context {
		return pluginkit.WithFetcher(ctx, func(_ context.Context, req pluginkit.FetchRequest) (pluginkit.FetchResponse, error) {
			assert.Equal(t, http.MethodPost, req.Method)
			assert.Equal(t, chanjingBaseURL+"/open/v1/access_token", req.URL)
			assert.JSONEq(t, `{"app_id":"sample-app","secret_key":"sample-secret"}`, req.Body)
			body, err := common.Marshal(map[string]any{
				"code": code, "data": map[string]any{"access_token": "sample-token", "expire_in": expires},
			})
			return pluginkit.FetchResponse{Status: status, Body: body}, err
		})
	}
	ctx := grant(t.Context(), http.StatusOK, 0, expiry)
	connected, err := plugin.CallLogin(ctx, chanjingBaseURL, pluginkit.LoginContext{}, nil, input)
	require.NoError(t, err)
	require.NotNil(t, connected.Result)
	assert.Equal(t, "sample-app", connected.Result.AccountID)
	assert.Equal(t, expiry, connected.Result.ExpiresAt)
	assert.Equal(t, "sample-token", connected.Result.Headers["access_token"])
	credential := pluginkit.CredentialContext{BaseURL: chanjingBaseURL, Credential: connected.Result.Credential}
	refreshed, err := plugin.CallRefresh(ctx, credential)
	require.NoError(t, err)
	assert.Equal(t, connected.Result.Headers, refreshed.Headers)

	_, err = plugin.CallLogin(grant(t.Context(), http.StatusOK, 0, 1), chanjingBaseURL, pluginkit.LoginContext{}, nil, input)
	require.ErrorContains(t, err, "valid access token")
	_, err = plugin.CallLogin(grant(t.Context(), http.StatusOK, 10400, expiry), chanjingBaseURL, pluginkit.LoginContext{}, nil, input)
	require.ErrorContains(t, err, "valid access token")
	assert.NotContains(t, err.Error(), "sample-token")
	_, err = plugin.CallLogin(t.Context(), "http://open-api.chanjing.cc", pluginkit.LoginContext{}, nil, input)
	require.ErrorContains(t, err, "official HTTPS API")
	_, err = plugin.CallSignRequest(t.Context(), credential, http.MethodGet, "https://example.org/open/v1/video", nil, "")
	require.ErrorContains(t, err, "destination is invalid")
	_, err = plugin.CallSignRequest(t.Context(), pluginkit.CredentialContext{BaseURL: chanjingBaseURL}, http.MethodGet, chanjingBaseURL+"/open/v1/video", nil, "")
	require.ErrorContains(t, err, "Connect a Chanjing account")
}

func TestChanjingTaskLifecycle(t *testing.T) {
	plugin, generation := registerChanjing(t)
	decode := func(path string, body map[string]any) map[string]any {
		t.Helper()
		binding, found := generation.LookupDeclaredRoute(http.MethodPost, "/chanjing/open/v1/"+path)
		require.True(t, found)
		intent, err := plugin.CallRouteDecode(t.Context(), 0, binding.Route.Decode, jsplugin.RouteRequestContext{
			Body: map[string]any{"kind": "json", "value": body},
		})
		require.NoError(t, err)
		return intent.Result
	}
	driver := func(intent map[string]any) map[string]any {
		return map[string]any{
			"baseUrl": chanjingBaseURL, "credential": map[string]any{"appId": "sample-app"},
			"action": intent["action"], "upstreamModel": intent["model"], "requestBody": intent["requestBody"],
		}
	}
	read, found := generation.LookupDeclaredRoute(http.MethodGet, "/chanjing/open/v1/common/create_upload_url")
	require.True(t, found)
	path, err := plugin.CallBuildReadPath(t.Context(), read.Route.Build, map[string]any{"query": map[string]any{"name": []any{"my clip.mp4"}}})
	require.NoError(t, err)
	assert.Equal(t, "/open/v1/common/create_upload_url?service=customised_person&name=my%20clip.mp4", path)
	upload, err := plugin.Engine.CallPath(t.Context(), "native", []string{"uploadLink"}, nil, map[string]any{
		"body": map[string]any{"code": 0, "data": map[string]any{
			"file_id": "sample-file", "mime_type": "video/mp4", "sign_url": "https://cdn.example/upload.mp4?signature=sample",
		}},
	})
	require.NoError(t, err)
	assert.Equal(t, map[string]any{
		"file_id": "sample-file", "mime_type": "video/mp4", "sign_url": "https://cdn.example/upload.mp4?signature=sample",
	}, upload.(map[string]any)["data"])

	avatar := driver(decode("create_customised_person", map[string]any{"name": "Demo avatar", "file_id": "sample-file", "callback": "https://ignored.example"}))
	avatarSubmit, err := plugin.CallRequestDescriptor(t.Context(), "buildSubmitRequest", avatar)
	require.NoError(t, err)
	assert.Equal(t, chanjingBaseURL+"/open/v1/create_customised_person", avatarSubmit.URL)
	assert.Equal(t, "application/json", avatarSubmit.Headers["Content-Type"])
	avatarBody, err := common.Marshal(avatarSubmit.Body)
	require.NoError(t, err)
	assert.JSONEq(t, `{"name":"Demo avatar","file_id":"sample-file","train_type":"both","language":"cn"}`, string(avatarBody))
	avatarCreated, err := plugin.CallParseSubmitResponse(t.Context(), avatar, pluginkit.SubmitResponse{
		StatusCode: http.StatusOK, Body: map[string]any{"code": 0, "data": "C-sample-avatar"},
	})
	require.NoError(t, err)
	assert.Equal(t, "C-sample-avatar", avatarCreated.TaskID)
	_, err = plugin.CallParseSubmitResponse(t.Context(), avatar, pluginkit.SubmitResponse{
		StatusCode: http.StatusOK, Body: map[string]any{"code": 400, "msg": "private input"},
	})
	require.ErrorContains(t, err, "code 400")
	assert.NotContains(t, err.Error(), "private input")
	avatar["taskId"] = avatarCreated.TaskID
	avatarQuery, err := plugin.CallRequestDescriptor(t.Context(), "buildQueryRequest", avatar)
	require.NoError(t, err)
	assert.Equal(t, chanjingBaseURL+"/open/v1/customised_person?id=C-sample-avatar", avatarQuery.URL)
	avatarResult := map[string]any{"code": 0, "data": map[string]any{
		"id": avatarCreated.TaskID, "status": 2, "audio_man_id": "sample-voice", "preview_url": "https://cdn.example/avatar.mp4",
	}}
	trained, err := plugin.CallParseTaskResult(t.Context(), avatar, avatarResult, nil)
	require.NoError(t, err)
	require.Equal(t, "SUCCESS", trained.Status)
	avatarArtifacts, err := plugin.CallListArtifacts(t.Context(), map[string]any{"action": avatar["action"], "status": trained.Status, "data": avatarResult})
	require.NoError(t, err)
	require.Len(t, avatarArtifacts, 1)
	assert.Equal(t, "preview", avatarArtifacts[0].Key)

	const script = "A short example."
	existing := driver(decode("create_video", map[string]any{
		"person": map[string]any{"id": "existing-avatar", "figure_type": "whole_body"},
		"audio":  map[string]any{"tts": map[string]any{"text": []any{script}, "audio_man": "existing-voice"}},
		"source": 1, "audio_source": 1,
	}))
	existingSubmit, err := plugin.CallRequestDescriptor(t.Context(), "buildSubmitRequest", existing)
	require.NoError(t, err)
	existingBody := existingSubmit.Body.(map[string]any)
	assert.Equal(t, "existing-avatar", existingBody["person"].(map[string]any)["id"])
	assert.Equal(t, "existing-voice", existingBody["audio"].(map[string]any)["tts"].(map[string]any)["audio_man"])

	input := map[string]any{
		"person_task_id": "task_trained",
		"audio":          map[string]any{"language": "en", "tts": map[string]any{"text": []any{script}}},
	}
	intent := decode("create_video", input)
	assert.Equal(t, []any{"task_trained"}, intent["originTaskIds"])
	video := driver(intent)
	_, err = plugin.CallRequestDescriptor(t.Context(), "buildSubmitRequest", video)
	require.ErrorContains(t, err, "completed Chanjing avatar")
	video["originTasks"] = []any{map[string]any{
		"taskId": "task_trained", "action": avatar["action"], "status": trained.Status, "upstreamTaskId": avatarCreated.TaskID, "data": avatarResult,
	}}
	videoSubmit, err := plugin.CallRequestDescriptor(t.Context(), "buildSubmitRequest", video)
	require.NoError(t, err)
	assert.Equal(t, chanjingBaseURL+"/open/v1/create_video", videoSubmit.URL)
	assert.Equal(t, "application/json", videoSubmit.Headers["Content-Type"])
	videoBody, err := common.Marshal(videoSubmit.Body)
	require.NoError(t, err)
	assert.JSONEq(t, `{
		"person":{"id":"C-sample-avatar","x":0,"y":0,"width":1080,"height":1920},
		"audio":{"type":"tts","language":"en","volume":100,"tts":{"text":["A short example."],"speed":1,"audio_man":"sample-voice"}},
		"bg_color":"#EDEDED","screen_width":1080,"screen_height":1920,"source":0,"audio_source":0,"model":0
	}`, string(videoBody))
	estimate, err := plugin.CallUsage(t.Context(), "extractUsage", video)
	require.NoError(t, err)
	assert.EqualValues(t, 6, estimate["seconds"])
	video["usagePurpose"] = "billing_ratios"
	_, err = plugin.CallUsage(t.Context(), "extractUsage", video)
	require.ErrorContains(t, err, "requires a task usage expression")

	video["taskId"] = "sample-video"
	videoQuery, err := plugin.CallRequestDescriptor(t.Context(), "buildQueryRequest", video)
	require.NoError(t, err)
	assert.Equal(t, chanjingBaseURL+"/open/v1/video?id=sample-video", videoQuery.URL)
	for _, tc := range []struct {
		name     string
		status   int
		duration any
		want     string
	}{
		{"queued", 10, nil, "QUEUED"},
		{"invalid result", 30, 3601, "UNKNOWN"},
		{"missing duration", 30, nil, "UNKNOWN"},
		{"failed", 50, 7.5, "FAILURE"},
		{"completed", 30, 7.5, "SUCCESS"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const videoURL = "https://cdn.example/result.mp4"
			body := map[string]any{"code": 0, "data": map[string]any{
				"id": "sample-video", "status": tc.status, "duration": tc.duration, "video_url": videoURL, "queue_status": "queued",
			}}
			result, err := plugin.CallParseTaskResult(t.Context(), video, body, nil)
			require.NoError(t, err)
			require.Equal(t, tc.want, result.Status)
			measured, err := plugin.CallUsage(t.Context(), "extractUsageOnComplete", video, map[string]any{"status": result.Status}, body)
			require.NoError(t, err)
			if result.Status != "SUCCESS" {
				assert.Empty(t, measured)
				return
			}
			assert.Equal(t, map[string]any{"seconds": 7.5}, measured)
			price := billingexpr.BillingSnapshot{ExprString: `u("seconds") * 0.02`, GroupRatio: 1, QuotaPerUnit: 10000, TaskUsageBilling: true}
			reserved, err := billingexpr.ComputeTieredQuotaWithRequest(&price, billingexpr.TokenParams{}, billingexpr.RequestInput{Usage: estimate})
			require.NoError(t, err)
			settled, err := billingexpr.ComputeTieredQuotaWithRequest(&price, billingexpr.TokenParams{}, billingexpr.RequestInput{Usage: measured})
			require.NoError(t, err)
			assert.Equal(t, 1200, reserved.ActualQuotaAfterGroup)
			assert.Equal(t, 1500, settled.ActualQuotaAfterGroup)
			artifacts, err := plugin.CallListArtifacts(t.Context(), map[string]any{"action": video["action"], "status": result.Status, "data": body})
			require.NoError(t, err)
			require.Len(t, artifacts, 1)
			content, err := plugin.CallRequestDescriptor(t.Context(), "buildContentRequest", map[string]any{
				"artifactKey": artifacts[0].Key, "data": body, "clientRequest": map[string]any{"method": http.MethodGet},
			})
			require.NoError(t, err)
			assert.Equal(t, videoURL, content.URL)
			assert.True(t, content.Credentialless)
			assert.Empty(t, content.Headers)
		})
	}
}
