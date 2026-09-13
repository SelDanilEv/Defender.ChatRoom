using System.Net.WebSockets;
using System.Text;

namespace Defender.ChatRoom.Tests;

public sealed class NeverCompletingWebSocket : FakeWebSocket
{
    public TaskCompletionSource<bool> SendStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public TaskCompletionSource<bool> SendCanceled { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public TaskCompletionSource<bool> CloseStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public TaskCompletionSource<bool> CloseCanceled { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public TaskCompletionSource<bool> ReleaseSend { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public TaskCompletionSource<bool> ReleaseClose { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public TaskCompletionSource<bool>? ReceiveGate { get; set; }
    public Func<string?, bool> ShouldBlockSend { get; set; } = _ => true;
    public bool ShouldBlockClose { get; set; } = true;

    public override async Task<WebSocketReceiveResult> ReceiveAsync(
        ArraySegment<byte> buffer,
        CancellationToken cancellationToken)
    {
        if (ReceiveGate != null)
        {
            await ReceiveGate.Task.WaitAsync(cancellationToken);
        }

        return await base.ReceiveAsync(buffer, cancellationToken);
    }

    public override async Task SendAsync(
        ArraySegment<byte> buffer,
        WebSocketMessageType messageType,
        bool endOfMessage,
        CancellationToken cancellationToken)
    {
        var text = messageType == WebSocketMessageType.Text
            ? Encoding.UTF8.GetString(buffer.Array!, buffer.Offset, buffer.Count)
            : null;
        if (!ShouldBlockSend(text))
        {
            await base.SendAsync(buffer, messageType, endOfMessage, cancellationToken);
            return;
        }

        SendStarted.TrySetResult(true);
        try
        {
            await ReleaseSend.Task.WaitAsync(cancellationToken);
        }
        catch (OperationCanceledException)
        {
            SendCanceled.TrySetResult(true);
            throw;
        }

        await base.SendAsync(buffer, messageType, endOfMessage, cancellationToken);
    }

    public override async Task CloseAsync(
        WebSocketCloseStatus closeStatus,
        string? statusDescription,
        CancellationToken cancellationToken)
    {
        if (!ShouldBlockClose)
        {
            await base.CloseAsync(closeStatus, statusDescription, cancellationToken);
            return;
        }

        CloseStarted.TrySetResult(true);
        try
        {
            await ReleaseClose.Task.WaitAsync(cancellationToken);
        }
        catch (OperationCanceledException)
        {
            CloseCanceled.TrySetResult(true);
            throw;
        }

        await base.CloseAsync(closeStatus, statusDescription, cancellationToken);
    }

    public void ReleaseAll()
    {
        ReleaseSend.TrySetResult(true);
        ReleaseClose.TrySetResult(true);
        ReceiveGate?.TrySetResult(true);
    }
}
