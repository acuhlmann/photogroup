import NetworkTopologyFinder from "../topology/NetworkTopologyFinder";
import Logger from 'js-logger';
import WebTorrent from 'webtorrent';
import { buildAnnounceList, withFallbackIceServers } from './DiscoveryConfig';
import { appUrl } from '../appBase';

const ICE_SERVERS_MAX_AGE_MS = 60 * 60 * 1000;

export default class TorrentCreator {

    constructor(service, emitter, parent, torrentAddition) {

        this.service = service;
        this.emitter = emitter;
        this.parent = parent;
        this.torrentAddition = torrentAddition;
    }

    /**
     * Setup announce URLs for WebTorrent
     * @param {string} [trackerWsUrl] - Optional tracker WebSocket URL from server config
     */
    static setupAnnounceUrls(trackerWsUrl) {
        let wsUrl;
        
        if (trackerWsUrl) {
            // Use the provided tracker URL from server config
            wsUrl = trackerWsUrl;
        } else {
            // Fallback to default behavior (should rarely happen)
            const isLocal = window.location.href.includes('localhost');
            wsUrl = isLocal ? 'ws://' + window.location.hostname + ':9000' : 'wss://' + window.location.hostname + appUrl('/ws');
            Logger.warn('Using fallback tracker URL: ' + wsUrl);
        }
        
        // Own tracker first, then public WebSocket trackers: if our tracker
        // socket dies (mobile backgrounding, network handover) discovery
        // still has somewhere to go.
        window.WEBTORRENT_ANNOUNCE = buildAnnounceList(wsUrl);

        Logger.info('trackers ' + window.WEBTORRENT_ANNOUNCE);
    }

    async start() {
        const steps = this.parent?.loadSteps;
        steps?.start('server');
        // Fetch both RTC config and tracker config in parallel
        const [iceServers, trackerConfig] = await Promise.all([
            this.service.getRtcConfig(),
            this.service.getTrackerConfig()
        ]);
        if (steps) {
            steps.logConfigRequests();
            const reached = Array.isArray(iceServers?.iceServers);
            if (reached) {
                const urls = iceServers.iceServers.flatMap(server => [].concat(server.urls || server.url || []));
                const count = scheme => urls.filter(url => String(url).startsWith(scheme)).length;
                steps.log('ice', `ICE servers: ${count('stun:')} STUN · ${count('turn')} TURN`);
                steps.done('server');
            } else {
                steps.log('server', 'No answer from the server');
                steps.fail('server');
            }
        }

        if(iceServers && Array.isArray(iceServers.iceServers)) {
            //TODO: does below make sense to add in addition to Twillio STUN?
            //seems the default of webtorrent: https://github.com/webtorrent/webtorrent/issues/831
            //https://github.com/feross/simple-peer/blob/4dcc8a7092e515297613cf2e41197aeb53986248/index.js#L161
            //iceServers.iceServers.unshift({ urls: 'stun:23.21.150.121' });
            //iceServers.iceServers.unshift({ urls: 'stun:stun.l.google.com:19302'});
        }

        this.iceServers = withFallbackIceServers(iceServers);
        this.iceServersFetchedAt = Date.now();
        
        // Store the tracker WebSocket URL for use by other components
        this.trackerWsUrl = trackerConfig?.wsUrl;
        Logger.info('Using tracker WebSocket URL: ' + this.trackerWsUrl);
        
        this.createWT();

        this.emitter.emit('iceDone');
        this.buildTopology();
    }

    /**
     * TURN credentials expire (Twilio's are minted per request), but a page
     * left open in a pocket all day keeps the ones it loaded with. Fetch new
     * ones and swap them into the very object WebTorrent was given: every
     * tracker client passes it to each new RTCPeerConnection.
     */
    refreshIceServers({ maxAgeMs = ICE_SERVERS_MAX_AGE_MS, now = Date.now() } = {}) {
        if (!this.iceServers || now - (this.iceServersFetchedAt || 0) < maxAgeMs) return Promise.resolve(false);
        // Resume fires several events at once: share one fetch. A failed one
        // leaves the age alone, so the next resume tries again.
        if (!this._iceRefresh) {
            this._iceRefresh = (async () => {
                const fresh = await this.service.getRtcConfig();
                if (!Array.isArray(fresh?.iceServers) || fresh.iceServers.length === 0) return false;
                this.iceServers.iceServers = fresh.iceServers;
                this.iceServersFetchedAt = now;
                Logger.info('refreshed ICE servers (' + fresh.iceServers.length + ')');
                return true;
            })().finally(() => { this._iceRefresh = null; });
        }
        return this._iceRefresh;
    }

    buildTopology() {

        const network = this.network = new NetworkTopologyFinder(this.service, this.emitter);
        network.start(this.iceServers);
    }

    createWT() {

        //TorrentCreator.setupAnnounceUrls();
        //const WebTorrent = window.WebTorrent;
        const client = new WebTorrent({
            tracker: {
                rtcConfig: this.iceServers
            },
            dht: false
        });
        Logger.info('client.peerId '+client.peerId);
        this.parent?.loadSteps?.log('webtorrent', `WebTorrent ready · peer id ${String(client.peerId).slice(0, 16)}…`);
        window.client = client; // for easier debugging
        TorrentCreator.setupAnnounceUrls(this.trackerWsUrl);
        this.client = client;
        this.emitter.emit('wtInitialized', client);

        const self = this;
        client.on('error', (err, arg) => {
            Logger.error('client.error '+err);

            self.emitter.emit('torrentError', err);

            /*
            const msg = err.message;
            const isDuplicateError = msg.indexOf('Cannot add duplicate') !== -1;
            if(!isDuplicateError) {
                return;
            }

            const torrentId = msg.substring(msg.lastIndexOf('torrent ') + 8, msg.length);
            const torrent = self.client.get(torrentId);
            self.emitter.emit('duplicate', {
                torrent: torrent,
                torrentId: torrentId,
                files: null});
            */
        });

        this.listenToTrackersChange(self, client.torrents);

        client.on('torrent', torrent => {
            Logger.debug('client.torrent numPeers '+ torrent.numPeers + ' infoHash ' + torrent.infoHash);
            self.numPeers = torrent.numPeers;
            self.emitter.emit('numPeers', Number(self.numPeers));

            torrent.discovery.on('peer', (peer, source) => self.torrentAddition.peer(peer, source));
            torrent.discovery.on('trackerAnnounce', (l) => {
                self.torrentAddition.trackerAnnounce(l)
            });
            torrent.discovery.on('warn', (err) => self.torrentAddition.warning(torrent, err));
            torrent.discovery.on('error', (err) => self.torrentAddition.warning(torrent, err));

            torrent.discovery.tracker._trackers.forEach(tracker => {

                if(!tracker.socket) {
                    return;
                }
                tracker.socket.on('data', data => {

                    try {
                        data = JSON.parse(data)
                    } catch (err) {
                        return
                    }
                    if(data.peer_id) {
                        data.peer_id = this.binaryToHex(data.peer_id);
                        Logger.debug('socket.peerId ' + data.peer_id);
                    }
                    if(data.info_hash) {
                        data.info_hash = this.binaryToHex(data.info_hash);
                        Logger.debug('socket.info_hash ' + data.info_hash);
                    }
                    if(data.answer) {
                        Logger.debug('socket.answer ' + data.answer);
                    }
                    if(data.offer) {
                        Logger.debug('socket.offer ' + data.offer);
                    }
                });
            });
        });

        return client;
    }

    binaryToHex(str) {
        if (typeof str !== 'string') {
            str = String(str)
        }
        return Buffer.from(str, 'binary').toString('hex')
    }

    listenToTrackersChange(self, torrents) {

        this.peers = new Map();

        /*const id = setInterval(() => {
            //this.listenToPCs(self, id, torrents);
        }, 1000);*/
    }

    listenToPCs(self, id, torrents) {

        if(torrents.length === 0) {
            return;
        }
        torrents.forEach(torrent => {

            const isReady = torrent.discovery && torrent.discovery.tracker
                && torrent.discovery.tracker._trackers && torrent.discovery.tracker._trackers.length > 0;
            if(isReady) {

                const trackers = torrent.discovery.tracker._trackers;

                //Logger.info('torrent trackers ready ' + trackers.length);

                trackers.forEach(tracker => {
                    const announceUrl = tracker.announceUrl;
                    if(tracker.peers) {
                        Object.values(tracker.peers).forEach(peer => {

                            const key = announceUrl + peer.channelName;
                            if(!self.peers.has(key)) {

                                //Logger.info('key ' + key);
                                self.peers.set(key, true);

                                const pc = peer._pc;
                                pc.addEventListener('icegatheringstatechange', event => {
                                    const state = event.target.iceGatheringState;
                                    //Logger.info(announceUrl + ' ' + event.type + ' ' + state);
                                    self.emitter.emit('pcEvent', event.type, state);
                                });
                                pc.addEventListener('signalingstatechange', event => {
                                    const state = event.target.signalingState;
                                    if(state === 'stable'
                                        && !event.target.localDescription && !event.target.remoteDescription) {
                                        //Logger.info(announceUrl + ' ' + event.type + ' new');
                                    } else if(state === 'closed') {
                                        //self.listenToTrackersChange(self, torrent);
                                    } else {
                                        //Logger.info(announceUrl + ' ' + event.type + ' ' + state);
                                    }

                                    self.emitter.emit('pcEvent', event.type, state);
                                });
                                pc.addEventListener('iceconnectionstatechange', event => {
                                    const state = event.target.iceConnectionState;
                                    //Logger.info(announceUrl + ' ' + event.type + ' ' + state);
                                    self.emitter.emit('pcEvent', event.type, state);

                                    if(state === 'connected' || state === 'completed') {
                                        //self.emitter.emit('torrentDone', torrent);
                                    }
                                });
                            }
                        })
                    }
                });
            }
        });
    }
}