using System.Net.WebSockets;
using System.Text;

namespace Defender.ChatRoom.Tests;

public class FakeWebSocket : WebSocket
{
    private sealed class ReceiveFrame
    {
        public required WebSocketMessageType MessageType { get; init; }
        public required byte[] Payload { get; init; }
        public required bool EndOfMessage { get; init; }
        public WebSocketCloseStatus? CloseStatus { get; init; }
        public string? CloseStatusDescription { get; init; }
        public int Offset { get; set; }
    }

    private WebSocketState _state = WebSocketState.Open;
    private readonly Queue<ReceiveFrame> _receiveFrames = new();
    private readonly object _receiveGuard = new();
    private readonly List<string> _sentTextMessages = new();
    private WebSocketCloseStatus? _receivedCloseStatus;

    public int ConcurrentSendCount { get; private set; }
    public int MaxObservedConcurrentSends { get; private set; }
    public int CompletedSendCount { get; private set; }
    public TimeSpan SendDelay { get; set; } = TimeSpan.Zero;
    public IReadOnlyList<string> SentTextMessages
    {
        get
        {
            lock (_sendGuard)
            {
                return _sentTextMessages.ToArray();
            }
        }
    }

    public WebSocketCloseStatus? CapturedCloseStatus { get; private set; }
    public string? CapturedCloseStatusDescription { get; private set; }

    private readonly object _sendGuard = new();

    public override WebSocketCloseStatus? CloseStatus => _receivedCloseStatus;
    public override string? CloseStatusDescription => CapturedCloseStatusDescription;
    public override WebSocketState State => _state;
    public override string? SubProtocol => null;

    public override void Abort() => _state = WebSocketState.Aborted;

    public override Task CloseAsync(WebSocketCloseStatus closeStatus, string? statusDescription, CancellationToken cancellationToken)
    {
        CapturedCloseStatus = closeStatus;
        CapturedCloseStatusDescription = statusDescription;
        _state = WebSocketState.Closed;
        return Task.CompletedTask;
    }

    public override Task CloseOutputAsync(WebSocketCloseStatus closeStatus, string? statusDescription, CancellationToken cancellationToken)
    {
        CapturedCloseStatus = closeStatus;
        CapturedCloseStatusDescription = statusDescription;
        _state = WebSocketState.Closed;
        return Task.CompletedTask;
    }

    public override void Dispose() => _state = WebSocketState.Closed;

    public override Task<WebSocketReceiveResult> ReceiveAsync(ArraySegment<byte> buffer, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();

        lock (_receiveGuard)
        {
            if (_receiveFrames.Count == 0)
            {
                throw new InvalidOperationException("No scripted WebSocket receive frame is available.");
            }

            var frame = _receiveFrames.Peek();
            var remaining = frame.Payload.Length - frame.Offset;
            var count = Math.Min(buffer.Count, remaining);
            if (count > 0)
            {
                frame.Payload.AsSpan(frame.Offset, count).CopyTo(buffer.AsSpan());
                frame.Offset += count;
            }

            if (frame.MessageType == WebSocketMessageType.Close)
            {
                _receivedCloseStatus = frame.CloseStatus;
            }

            var endOfMessage = frame.Offset >= frame.Payload.Length && frame.EndOfMessage;
            if (frame.MessageType == WebSocketMessageType.Close || frame.Offset >= frame.Payload.Length)
            {
                _receiveFrames.Dequeue();
            }

            return Task.FromResult(new WebSocketReceiveResult(
                count,
                frame.MessageType,
                endOfMessage,
                frame.CloseStatus,
                frame.CloseStatusDescription));
        }
    }

    public void EnqueueReceiveFrame(
        WebSocketMessageType messageType,
        byte[] payload,
        bool endOfMessage = true,
        WebSocketCloseStatus? closeStatus = null,
        string? closeStatusDescription = null)
    {
        lock (_receiveGuard)
        {
            _receiveFrames.Enqueue(new ReceiveFrame
            {
                MessageType = messageType,
                Payload = payload,
                EndOfMessage = endOfMessage,
                CloseStatus = closeStatus,
                CloseStatusDescription = closeStatusDescription
            });
        }
    }

    public void EnqueueTextFrame(string text, bool endOfMessage = true)
    {
        EnqueueReceiveFrame(WebSocketMessageType.Text, Encoding.UTF8.GetBytes(text), endOfMessage);
    }

    public void EnqueueBinaryFrame(byte[] payload, bool endOfMessage = true)
    {
        EnqueueReceiveFrame(WebSocketMessageType.Binary, payload, endOfMessage);
    }

    public void EnqueueCloseFrame(
        WebSocketCloseStatus closeStatus = WebSocketCloseStatus.NormalClosure,
        string? closeStatusDescription = null)
    {
        EnqueueReceiveFrame(WebSocketMessageType.Close, Array.Empty<byte>(), true, closeStatus, closeStatusDescription);
    }

    public override async Task SendAsync(ArraySegment<byte> buffer, WebSocketMessageType messageType, bool endOfMessage, CancellationToken cancellationToken)
    {
        lock (_sendGuard)
        {
            ConcurrentSendCount++;
            if (ConcurrentSendCount > MaxObservedConcurrentSends)
            {
                MaxObservedConcurrentSends = ConcurrentSendCount;
            }
        }

        try
        {
            if (messageType == WebSocketMessageType.Text)
            {
                lock (_sendGuard)
                {
                    _sentTextMessages.Add(Encoding.UTF8.GetString(buffer.Array!, buffer.Offset, buffer.Count));
                }
            }

            if (SendDelay > TimeSpan.Zero)
            {
                await Task.Delay(SendDelay, cancellationToken);
            }
        }
        finally
        {
            lock (_sendGuard)
            {
                ConcurrentSendCount--;
                CompletedSendCount++;
            }
        }
    }
}
