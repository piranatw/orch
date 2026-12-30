# Orch on another computer. Override with e.g. ORCH_HOST=name ORCH_LOCAL_PORT=4320 make tunnel
.PHONY: help up down status network tunnel tunnel-stop remote-install remote-start remote-stop

help:
	@echo "make remote-install  copy Orch to the other computer and build it (also to update it)"
	@echo "make up              check the connection, start Orch there and open the tunnel"
	@echo "make down            close the tunnel and stop Orch there"
	@echo "make status          show what is running and the address"
	@echo "Separately: network, remote-start, remote-stop, tunnel, tunnel-stop"

up: network remote-start tunnel
down: tunnel-stop remote-stop
status network tunnel tunnel-stop:
	@scripts/remote.sh $@
remote-install remote-start remote-stop:
	@scripts/remote.sh $(@:remote-%=%)
